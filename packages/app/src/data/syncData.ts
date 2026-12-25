/**
 * The device's side of sync in the database (prompt 08 §9). Main does the network; this keeps the
 * outbox, applies what the server sent, and remembers conflicts and refused changes.
 */
import {
  AlertSchema,
  DirectorySchema,
  ExtDataSchema,
  GrantSchema,
  ItemSchema,
  OpBuilder,
  OverlaySchema,
  isProvided,
  RecurrenceExceptionSchema,
  TrackerLinkSchema,
  newOpGroupId,
  newOpId,
  splitExtDataKey,
  type Alert,
  type ExtData,
  type Overlay,
  type RecurrenceException,
  type TrackerLink,
  type DeviceId,
  type Directory,
  type EntityType,
  type IdGenerator,
  type Instant,
  type Item,
  type Operation,
  type Principal,
} from '@synqroy/core';
import { mergeOp, type PullPage, type PushResult, type SyncView, type Write } from '@synqroy/sync';
import type { z } from 'zod';
import type { Db, SqlValue } from '@synqroy/host/db';
import type { ChangeBatch } from '@synqroy/host/pipeline';
import {
  parseDirectory,
  parseItem,
  putDirectory,
  putItem,
  type Changed,
} from '@synqroy/host/store';

const SCHEMAS: Record<EntityType, z.ZodType> = {
  item: ItemSchema,
  directory: DirectorySchema,
  exception: RecurrenceExceptionSchema,
  alert: AlertSchema,
  grant: GrantSchema,
  trackerLink: TrackerLinkSchema,
  overlay: OverlaySchema,
  extData: ExtDataSchema,
};

/** Where the entities that are stored whole live. */
const RECORDS = {
  exception: { table: 'recurrence_exceptions', keys: ['series_id', 'recurrence_id'] },
  alert: { table: 'alerts', keys: ['id'] },
  trackerLink: { table: 'tracker_links', keys: ['tracker_id', 'item_id'] },
  overlay: { table: 'overlays', keys: ['user_id', 'item_id'] },
} as const;
type RecordType = keyof typeof RECORDS;

const COLUMNS: Record<RecordType, (e: Record<string, unknown>) => [string[], SqlValue[]]> = {
  exception: (e) => [
    ['series_id', 'recurrence_id'],
    [String(e.seriesId), String(e.recurrenceId)],
  ],
  alert: (e) => [
    ['id', 'item_id'],
    [String(e.id), String(e.itemId)],
  ],
  trackerLink: (e) => [
    ['tracker_id', 'item_id'],
    [String(e.trackerId), String(e.itemId)],
  ],
  overlay: (e) => [
    ['user_id', 'item_id'],
    [String(e.userId), String(e.itemId)],
  ],
};

/** Everything that belongs to the account, children before parents. */
const SYNCED_TABLES = [
  'recurrence_exceptions',
  'alerts',
  'tracker_links',
  'overlays',
  'attachments',
  'items',
  'directories',
  'outbox',
  'oplog',
  'sync_conflicts',
  'sync_problems',
] as const;

/** What extensions saved for the person (`storage.synced`) is part of the account too. */
const SYNCED_KV = "DELETE FROM extension_kv WHERE scope = 'synced'";

/** Access given to extensions is decided on each device and never travels. */
const stays = (type: EntityType): boolean => type === 'grant';

export interface SyncStatus {
  readonly userId: string | null;
  readonly pending: number;
  readonly conflicts: number;
  readonly problems: number;
  /** Whether this device has anything worth asking about before it joins an account. */
  readonly hasData: boolean;
}

export interface SyncDataDeps {
  readonly db: Db;
  readonly ids: IdGenerator;
  readonly now: () => Instant;
  readonly actor: Principal;
  readonly deviceId: DeviceId;
  readonly publish: (batch: ChangeBatch) => void;
  readonly backup: () => void;
}

export class SyncData {
  constructor(private readonly deps: SyncDataDeps) {}

  private get db(): Db {
    return this.deps.db;
  }

  private meta(key: string): string | undefined {
    const v = this.db.get('SELECT value FROM meta WHERE key = ?', [key])?.value;
    return typeof v === 'string' ? v : undefined;
  }
  private setMeta(key: string, value: string | undefined): void {
    if (value === undefined) this.db.run('DELETE FROM meta WHERE key = ?', [key]);
    else this.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [key, value]);
  }

  private count(sql: string): number {
    return Number(this.db.get(sql)?.n ?? 0);
  }

  status(): SyncStatus {
    const userId = this.meta('sync_user') ?? null;
    return {
      userId,
      pending: userId === null ? 0 : this.count('SELECT COUNT(*) AS n FROM outbox'),
      conflicts: this.count('SELECT COUNT(*) AS n FROM sync_conflicts'),
      problems: this.count('SELECT COUNT(*) AS n FROM sync_problems'),
      hasData:
        this.count('SELECT COUNT(*) AS n FROM items WHERE deleted_at IS NULL') +
          this.count('SELECT COUNT(*) AS n FROM directories WHERE deleted_at IS NULL') >
        0,
    };
  }

  // ---- joining and leaving an account -----------------------------------------------------------

  /**
   * `merge` sends what is on this device to the account; `replace` drops it (after a backup) in
   * favour of the account's data.
   */
  link(userId: string, mode: 'merge' | 'replace'): void {
    if (mode === 'replace') this.deps.backup();
    this.db.immediate(() => {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      if (mode === 'replace') {
        for (const table of SYNCED_TABLES) this.db.run(`DELETE FROM ${table}`);
        this.db.run(SYNCED_KV);
      } else {
        for (const table of ['outbox', 'sync_conflicts', 'sync_problems']) {
          this.db.run(`DELETE FROM ${table}`);
        }
        this.queueEverything();
      }
      this.setMeta('redo_stack', '[]');
      this.setMeta('sync_user', userId);
      this.setMeta('sync_cursor', '0');
    });
    if (mode === 'replace') this.publishAll();
  }

  unlink(): void {
    this.setMeta('sync_user', undefined);
    this.setMeta('sync_cursor', undefined);
  }

  /** Remote wipe: removes the account's data and extension data from this device. */
  wipe(): void {
    this.db.immediate(() => {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      for (const table of [
        ...SYNCED_TABLES,
        'extension_kv',
        'extension_secrets',
        'ext_connections',
        'fired_alerts',
      ]) {
        this.db.run(`DELETE FROM ${table}`);
      }
      this.unlink();
    });
    this.publishAll();
  }

  /** The first upload: one create per live thing, folders before their contents. */
  private queueEverything(): void {
    const op = new OpBuilder({
      actor: this.deps.actor,
      deviceId: this.deps.deviceId,
      groupId: newOpGroupId(this.deps.ids),
      now: this.deps.now(),
      newOpId: () => newOpId(this.deps.ids),
    });
    const queue = (o: Operation) => {
      this.db.run('INSERT INTO outbox(op_id, created_at, op_json) VALUES (?,?,?)', [
        o.opId,
        o.createdAt,
        JSON.stringify(o),
      ]);
    };
    const dirs = this.db
      .all('SELECT json FROM directories WHERE deleted_at IS NULL')
      .map((r) => parseDirectory(r.json));
    const sent = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const d of dirs) {
        if (sent.has(d.id) || (d.parentId !== null && !sent.has(d.parentId))) continue;
        queue(op.createDirectory(d));
        sent.add(d.id);
        grew = true;
      }
    }
    const items = new Set<string>();
    for (const r of this.db.all('SELECT json FROM items WHERE deleted_at IS NULL ORDER BY seq')) {
      const item = parseItem(r.json);
      if (isProvided(item)) continue;
      queue(op.createItem(item));
      items.add(item.id);
    }
    const owned = (id: string): boolean => items.has(id);
    for (const e of this.records<RecurrenceException>('exception')) {
      if (owned(e.seriesId)) queue(op.upsertException(null, e));
    }
    for (const a of this.records<Alert>('alert')) {
      if (owned(a.itemId)) queue(op.upsertAlert(null, a));
    }
    for (const l of this.records<TrackerLink>('trackerLink')) {
      if (owned(l.itemId)) queue(op.setTrackerLink(null, l));
    }
    for (const o of this.records<Overlay>('overlay')) {
      if (owned(o.itemId)) queue(op.upsertOverlay(null, o));
    }
    for (const r of this.db.all(
      "SELECT ext_id, key, json FROM extension_kv WHERE scope = 'synced'",
    )) {
      queue(
        op.setExtData(null, {
          extId: String(r.ext_id),
          key: String(r.key),
          value: JSON.parse(String(r.json)) as ExtData['value'],
        }),
      );
    }
  }

  private records<T>(type: RecordType): T[] {
    return this.db
      .all(`SELECT json FROM ${RECORDS[type].table}`)
      .map((r) => JSON.parse(String(r.json)) as T);
  }

  // ---- the engine's store -------------------------------------------------------------------------

  pending(limit: number): Operation[] {
    const rows = this.db.all(
      `SELECT b.op_id, COALESCE(b.op_json, o.op_json) AS json FROM outbox b
       LEFT JOIN oplog o ON o.op_id = b.op_id ORDER BY b.seq LIMIT ?`,
      [limit],
    );
    const ops: Operation[] = [];
    for (const r of rows) {
      const op = typeof r.json === 'string' ? (JSON.parse(r.json) as Operation) : undefined;
      if (op === undefined || stays(op.entity.type)) {
        this.db.run('DELETE FROM outbox WHERE op_id = ?', [String(r.op_id)]);
      } else ops.push(this.withoutProvided(op));
    }
    // A batch made only of things that stay here must not look like the end of the queue.
    return ops.length === 0 && rows.length > 0 ? this.pending(limit) : ops;
  }

  /** A folder is deleted or restored with its contents; provided events are not named to the server. */
  private withoutProvided(op: Operation): Operation {
    if (op.kind !== 'directory.delete' && op.kind !== 'directory.restore') return op;
    const itemIds = op.payload.itemIds.filter((id) => {
      const item = this.view.get('item', id) as Item | undefined;
      return item === undefined || !isProvided(item);
    });
    return itemIds.length === op.payload.itemIds.length
      ? op
      : { ...op, payload: { ...op.payload, itemIds } };
  }

  settle(ops: readonly Operation[], results: readonly PushResult[]): void {
    const byId = new Map(ops.map((o) => [String(o.opId), o]));
    this.db.immediate(() => {
      for (const op of ops) this.db.run('DELETE FROM outbox WHERE op_id = ?', [op.opId]);
      for (const r of results) {
        const op = byId.get(r.opId);
        if (r.status !== 'rejected' || op === undefined) continue;
        this.db.run(
          `INSERT OR REPLACE INTO sync_problems(op_id, kind, entity_type, entity_id, code, message, at)
           VALUES (?,?,?,?,?,?,?)`,
          [
            r.opId,
            op.kind,
            op.entity.type,
            op.entity.id,
            r.code ?? '',
            r.message ?? '',
            this.deps.now(),
          ],
        );
      }
    });
  }

  cursor(): number {
    return Number(this.meta('sync_cursor') ?? 0);
  }

  /** Forgets what came from the server, keeping unsent changes, before a full download. */
  reset(): void {
    this.setMeta('sync_cursor', '0');
  }

  /**
   * The account's data was deleted on purpose (another device overwrote it): drop what this device
   * holds of it, after a backup, and download what the account has now.
   */
  wipeSynced(): void {
    this.deps.backup();
    this.db.immediate(() => {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      for (const table of SYNCED_TABLES) this.db.run(`DELETE FROM ${table}`);
      this.db.run(SYNCED_KV);
      for (const table of ['outbox', 'sync_conflicts', 'sync_problems']) {
        this.db.run(`DELETE FROM ${table}`);
      }
      this.setMeta('redo_stack', '[]');
      this.setMeta('sync_cursor', '0');
    });
    this.publishAll();
  }

  apply(page: PullPage): void {
    const changed = new Map<string, Changed>();
    this.db.immediate(() => {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      // Removals first: a replacement may reuse the removed item's outside id.
      for (const c of page.changes) if (c.entity === null) this.write(c, changed);
      for (const c of page.changes) if (c.entity !== null) this.write(c, changed);
      for (const op of this.pending(100_000)) {
        for (const w of mergeOp(this.view, op).writes) this.write(w, changed);
      }
      const gone = this.dismissed();
      for (const c of page.conflicts) {
        // One that was dismissed comes back with every full pull (a new sign-in, a restart from zero).
        if (gone.has(c.id)) continue;
        this.db.run(
          `INSERT OR IGNORE INTO sync_conflicts(id, type, key, field, kept, lost, created_at)
           VALUES (?,?,?,?,?,?,?)`,
          [
            c.id,
            c.type,
            c.key,
            c.field,
            JSON.stringify(c.kept),
            JSON.stringify(c.lost),
            c.createdAt,
          ],
        );
      }
      this.setMeta('sync_cursor', String(page.nextCursor));
    });
    if (changed.size > 0) this.publish([...changed.values()]);
  }

  private write(w: Write, changed: Map<string, Changed>): void {
    const type = w.type;
    if (stays(type)) return;
    if (w.entity !== null && !SCHEMAS[type].safeParse(w.entity).success) {
      process.stderr.write(`sync: skipped an invalid ${type} from the server\n`);
      return;
    }
    const before = this.view.get(type, w.key);
    if (w.entity === null ? before === undefined : same(before, w.entity)) return;
    changed.set(`${type} ${w.key}`, {
      type,
      id: w.key,
      kind: w.entity === null ? 'deleted' : before === undefined ? 'created' : 'updated',
    });

    if (type === 'item') {
      if (w.entity === null) this.removeItem(w.key);
      else {
        const item = w.entity as Item;
        const { extensionId, externalId } = item.source;
        if (extensionId !== undefined && externalId !== undefined) {
          const twin = this.view.findExternal(extensionId, externalId);
          // An unsent copy of the same outside thing; replaying its create merges the two.
          if (twin !== undefined && twin.id !== item.id) this.removeItem(twin.id);
        }
        putItem(this.db, item);
      }
    } else if (type === 'directory') {
      if (w.entity !== null) putDirectory(this.db, w.entity as Directory);
    } else if (type === 'extData') {
      const { extId, key } = splitExtDataKey(w.key);
      if (w.entity === null) {
        this.db.run("DELETE FROM extension_kv WHERE ext_id = ? AND scope = 'synced' AND key = ?", [
          extId,
          key,
        ]);
      } else {
        const json = JSON.stringify((w.entity as ExtData).value);
        this.db.run(
          `INSERT INTO extension_kv(ext_id, scope, key, json, size) VALUES (?, 'synced', ?, ?, ?)
           ON CONFLICT(ext_id, scope, key) DO UPDATE SET json = excluded.json, size = excluded.size`,
          [extId, key, json, bytes(json) + bytes(key)],
        );
      }
    } else if (type !== 'grant') {
      const { table, keys } = RECORDS[type];
      if (w.entity === null) {
        const where = keys.map((k) => `${k} = ?`).join(' AND ');
        this.db.run(`DELETE FROM ${table} WHERE ${where}`, w.key.split('|'));
      } else {
        const [names, values] = COLUMNS[type](w.entity as Record<string, unknown>);
        this.db.run(
          `INSERT OR REPLACE INTO ${table}(${names.join(', ')}, json) VALUES (${names.map(() => '?').join(', ')}, ?)`,
          [...values, JSON.stringify(w.entity)],
        );
      }
    }
  }

  private removeItem(id: string): void {
    this.db.run('DELETE FROM recurrence_exceptions WHERE series_id = ?', [id]);
    this.db.run('DELETE FROM alerts WHERE item_id = ?', [id]);
    this.db.run('DELETE FROM tracker_links WHERE item_id = ? OR tracker_id = ?', [id, id]);
    this.db.run('DELETE FROM overlays WHERE item_id = ?', [id]);
    this.db.run('DELETE FROM items WHERE id = ?', [id]);
  }

  readonly view: SyncView = {
    get: (type, key) => {
      if (type === 'grant') return undefined;
      if (type === 'extData') {
        const { extId, key: name } = splitExtDataKey(key);
        const r = this.db.get(
          "SELECT json FROM extension_kv WHERE ext_id = ? AND scope = 'synced' AND key = ?",
          [extId, name],
        );
        return r === undefined
          ? undefined
          : { extId, key: name, value: JSON.parse(String(r.json)) as ExtData['value'] };
      }
      const [table, keys] =
        type === 'item'
          ? ['items', ['id']]
          : type === 'directory'
            ? ['directories', ['id']]
            : [RECORDS[type].table, RECORDS[type].keys];
      const parts = keys.length === 1 ? [key] : key.split('|');
      const r = this.db.get(
        `SELECT json FROM ${table} WHERE ${keys.map((k) => `${k} = ?`).join(' AND ')}`,
        parts,
      );
      return r === undefined ? undefined : (JSON.parse(String(r.json)) as object);
    },
    directories: () =>
      this.db.all('SELECT json FROM directories').map((r) => parseDirectory(r.json)),
    itemsIn: (ids) =>
      [...ids].flatMap((id) =>
        this.db
          .all('SELECT json FROM items WHERE directory_id = ?', [id])
          .map((r) => parseItem(r.json)),
      ),
    findExternal: (extensionId, externalId) => {
      const r = this.db.get(
        'SELECT json FROM items WHERE source_extension_id = ? AND source_external_id = ?',
        [extensionId, externalId],
      );
      return r === undefined ? undefined : parseItem(r.json);
    },
  };

  private publish(entities: Changed[]): void {
    const { aclVersion, seq } = this.db.immediate(() => {
      const bump = (key: string): number => {
        const next = Number(this.meta(key) ?? 0) + 1;
        this.setMeta(key, String(next));
        return next;
      };
      return { aclVersion: bump('acl_version'), seq: bump('seq') };
    });
    this.deps.publish({ aclVersion, seq, groupId: String(newOpGroupId(this.deps.ids)), entities });
  }

  /** After data disappears wholesale, tell the screens to reload. */
  private publishAll(): void {
    this.publish([
      { type: 'item', id: '*', kind: 'deleted' },
      { type: 'directory', id: '*', kind: 'deleted' },
    ]);
  }

  // ---- what the person can look at ----------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
  conflicts() {
    return this.db
      .all('SELECT * FROM sync_conflicts ORDER BY created_at DESC LIMIT 200')
      .map((r) => {
        const type = String(r.type);
        const title =
          type === 'item' || type === 'directory'
            ? (this.view.get(type, String(r.key)) as { title?: string; name?: string } | undefined)
            : undefined;
        return {
          id: String(r.id),
          type,
          key: String(r.key),
          title: title?.title ?? title?.name ?? '',
          field: String(r.field),
          kept: JSON.parse(String(r.kept)) as unknown,
          lost: JSON.parse(String(r.lost)) as unknown,
          at: String(r.created_at),
        };
      });
  }

  // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
  problems() {
    return this.db.all('SELECT * FROM sync_problems ORDER BY at DESC LIMIT 200').map((r) => ({
      id: String(r.op_id),
      kind: String(r.kind),
      message: String(r.message),
      at: String(r.at),
    }));
  }

  /** Ids of conflicts the person dismissed; kept so a later full pull does not bring them back. */
  private dismissed(): Set<string> {
    try {
      return new Set(JSON.parse(this.meta('sync_dismissed') ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  }

  private remember(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const all = [...this.dismissed(), ...ids].slice(-5000);
    this.setMeta('sync_dismissed', JSON.stringify(all));
  }

  dismiss(id: string): void {
    this.remember([id]);
    this.db.run('DELETE FROM sync_conflicts WHERE id = ?', [id]);
    this.db.run('DELETE FROM sync_problems WHERE op_id = ?', [id]);
  }

  dismissAll(): void {
    this.remember(this.db.all('SELECT id FROM sync_conflicts').map((r) => String(r.id)));
    this.db.run('DELETE FROM sync_conflicts');
    this.db.run('DELETE FROM sync_problems');
  }
}

const bytes = (text: string): number => new TextEncoder().encode(text).length;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One entry point for main (never the renderer). */
export function syncOp(sync: SyncData, op: string, args: unknown): unknown {
  const a = args as never;
  switch (op) {
    case 'status':
      return sync.status();
    case 'link': {
      const { userId, mode } = a as { userId: string; mode: 'merge' | 'replace' };
      sync.link(userId, mode);
      return sync.status();
    }
    case 'unlink':
      sync.unlink();
      return sync.status();
    case 'wipe':
      sync.wipe();
      return sync.status();
    case 'pending':
      return sync.pending((a as { limit: number }).limit);
    case 'settle': {
      const { ops, results } = a as { ops: Operation[]; results: PushResult[] };
      sync.settle(ops, results);
      return {};
    }
    case 'cursor':
      return sync.cursor();
    case 'reset':
      sync.reset();
      return {};
    case 'wipeSynced':
      sync.wipeSynced();
      return {};
    case 'apply':
      sync.apply((a as { page: PullPage }).page);
      return {};
    case 'conflicts':
      return sync.conflicts();
    case 'problems':
      return sync.problems();
    case 'dismiss':
      sync.dismiss((a as { id: string }).id);
      return {};
    case 'dismissAll':
      sync.dismissAll();
      return {};
    default:
      throw new Error(`Unknown sync operation ${op}`);
  }
}
