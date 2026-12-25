/**
 * The data side of the extension API (prompt 05 §5.4). Everything that reads or writes user data
 * on behalf of an extension runs here, next to the database: the installation row is re-read on
 * every call (so a revoke is visible at once), reads are filtered and cut down per item, and
 * writes go through `applyOperations` with the in-transaction authoriser.
 */
import {
  AlertSchema,
  RecurrenceExceptionSchema,
  busyIntervals,
  findFreeSlots,
  isProvided,
  newAlertId,
  type Alert,
  OpBuilder,
  appendSortKey,
  effectiveReadLevel,
  evaluate,
  newDirectoryId,
  newGrantId,
  newItemId,
  newOpGroupId,
  newOpId,
  project,
  resolve,
  resolveInDirectory,
  planRestore,
  treeOf,
  type Capability,
  type DeviceId,
  type Directory,
  type Grant,
  type Level,
  type DirectoryId,
  type ExtData as SavedValue,
  type Instant,
  type Item,
  type Operation,
  type Principal,
  type ProjectedItem,
  type UserId,
} from '@synqroy/core';
import {
  METHODS,
  type ItemInput,
  type ItemPatch,
  type MethodName,
  type ProvidedEvent,
  type QueryOptions,
} from '@synqroy/protocol';
import { err, ok } from '@synqroy/core';
import { extError, type ExtError, type ExtResult } from './errors.js';
import {
  authorizeOps,
  loadAclContext,
  type InstallationRow,
  type InstallStatus,
} from './authorize.js';
import type { Db } from './db.js';
import { applyOperations, type PipelineDeps } from './pipeline.js';
import * as prefs from './extPrefs.js';
import { exceptionsFor, getItem, listDirectories, queryWindow, specFor } from './queries.js';
import {
  chosenPlace,
  choosePlace,
  placesOf,
  providedItems,
  rememberedFolder,
  purgeItems,
  removeEmptyProvidedFolders,
  resolvePlace,
  setProvided,
} from './provided.js';
import { parseItem } from './store.js';

export interface ExtDataLimits {
  readonly kvValueBytes: number;
  readonly kvTotalLocalBytes: number;
  readonly kvTotalSyncedBytes: number;
  readonly maxUpsertMany: number;
}

/** One place of an extension, as Settings shows it. */
export interface PlaceState {
  readonly id: string;
  readonly title: string;
  /** Nothing was chosen: it goes to the default path. */
  readonly isDefault: boolean;
  /** The folder it goes to; `null` when that is the top level or not made yet. */
  readonly dirId: string | null;
  /** Folder names from the top, for showing. */
  readonly path: readonly string[];
  /** Events of this extension in that folder. */
  readonly count: number;
}

export interface InstallInput {
  readonly id: string;
  readonly version: string;
  readonly dev: boolean;
  readonly source: string;
  readonly sha256: string;
  readonly approved: readonly Capability[];
  readonly manageOwnItems: boolean;
  readonly approvedOrigins: readonly string[];
  readonly manifest: unknown;
  readonly mountDirectoryId: string | null;
}

const DATA_METHODS = new Set<string>([
  'alerts.list',
  'alerts.set',
  'recurrence.skipOccurrence',
  'recurrence.overrideOccurrence',
  'availability.findFreeSlots',
  'settings.get',
  'settings.getAll',
  'settings.update',
  'scheduler.register',
  'scheduler.cancel',
  'scheduler.list',
  'notifications.schedule',
  'notifications.cancel',
  'notifications.list',
  'items.get',
  'items.query',
  'items.create',
  'items.update',
  'items.upsert',
  'items.upsertMany',
  'items.delete',
  'items.restore',
  'items.move',
  'items.changesSince',
  'occurrences.query',
  'directories.list',
  'directories.get',
  'directories.create',
  'directories.rename',
  'directories.move',
  'availability.query',
  'provided.set',
]);

const isStorage = (m: string): boolean => m.startsWith('storage.');
export const isDataMethod = (m: string): boolean => DATA_METHODS.has(m) || isStorage(m);

function rowOf(r: Record<string, unknown>): InstallationRow {
  return {
    id: String(r.id),
    version: String(r.version),
    status: r.status as InstallStatus,
    dev: Number(r.dev) === 1,
    approved: JSON.parse(String(r.approved)) as Capability[],
    manageOwnItems: Number(r.manage_own_items) === 1,
    approvedOrigins: JSON.parse(String(r.approved_origins)) as string[],
    mountDirectoryId: typeof r.mount_directory_id === 'string' ? r.mount_directory_id : null,
  };
}

/** The item an alert or recurrence-exception operation belongs to. */
function ownerItemOf(op: Operation): string | undefined {
  const payload = op.payload as {
    after?: { itemId?: string; seriesId?: string };
    entity?: { itemId?: string; seriesId?: string };
  };
  const e = payload.after ?? payload.entity;
  if (op.kind.startsWith('alert')) return e?.itemId;
  return op.kind.startsWith('exception') ? e?.seriesId : undefined;
}

/** Whether a call sets `locked: true` on anything. */
function asksToLock(method: string, params: unknown): boolean {
  const p = params as {
    locked?: unknown;
    patch?: { locked?: unknown };
    item?: { locked?: unknown };
    items?: { item?: { locked?: unknown } }[];
  };
  switch (method) {
    case 'items.create':
      return p.locked === true;
    case 'items.update':
      return p.patch?.locked === true;
    case 'items.upsert':
      return p.item?.locked === true;
    case 'items.upsertMany':
      return p.items?.some((e) => e.item?.locked === true) === true;
    default:
      return false;
  }
}

export class ExtData {
  constructor(
    private readonly deps: PipelineDeps,
    private readonly userId: UserId,
    private readonly deviceId: DeviceId,
    private readonly limits: ExtDataLimits,
  ) {}

  private get db(): Db {
    return this.deps.db;
  }

  // ---- installations ----------------------------------------------------------------------------

  installation(id: string): InstallationRow | undefined {
    const r = this.db.get('SELECT * FROM installations WHERE id = ?', [id]);
    return r === undefined ? undefined : rowOf(r);
  }

  installations(): (InstallationRow & {
    manifest: unknown;
    sha256: string;
    source: string;
    mountDirectoryId: string | null;
    installedAt: string;
    crashes: number[];
  })[] {
    return this.db.all('SELECT * FROM installations ORDER BY id').map((r) => ({
      ...rowOf(r),
      manifest: JSON.parse(String(r.manifest)) as unknown,
      sha256: String(r.sha256),
      source: String(r.source),
      mountDirectoryId: typeof r.mount_directory_id === 'string' ? r.mount_directory_id : null,
      installedAt: String(r.installed_at),
      crashes: JSON.parse(String(r.crashes)) as number[],
    }));
  }

  /** Inserts or updates; a changed approval bumps `acl_version` so cached decisions are dropped. */
  installationUpsert(i: InstallInput): void {
    const now = this.deps.now();
    this.db.immediate(() => {
      this.db.run(
        `INSERT INTO installations(id, version, status, dev, source, sha256, approved, manage_own_items,
           approved_origins, manifest, mount_directory_id, installed_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET version=excluded.version, status='active', dev=excluded.dev,
           source=excluded.source, sha256=excluded.sha256, approved=excluded.approved,
           manage_own_items=excluded.manage_own_items, approved_origins=excluded.approved_origins,
           manifest=excluded.manifest, mount_directory_id=excluded.mount_directory_id,
           updated_at=excluded.updated_at`,
        [
          i.id,
          i.version,
          'active',
          i.dev ? 1 : 0,
          i.source,
          i.sha256,
          JSON.stringify(i.approved),
          i.manageOwnItems ? 1 : 0,
          JSON.stringify(i.approvedOrigins),
          JSON.stringify(i.manifest),
          i.mountDirectoryId,
          now,
          now,
        ],
      );
      this.bumpAcl();
    });
  }

  setStatus(id: string, status: InstallStatus): void {
    this.db.immediate(() => {
      this.db.run('UPDATE installations SET status = ?, updated_at = ? WHERE id = ?', [
        status,
        this.deps.now(),
        id,
      ]);
      // Turning an extension back on is the user's decision: start its crash count afresh.
      if (status === 'active')
        this.db.run("UPDATE installations SET crashes = '[]' WHERE id = ?", [id]);
      this.bumpAcl();
    });
  }

  setApproval(
    id: string,
    approved: readonly Capability[],
    origins: readonly string[],
    manage: boolean,
  ): void {
    this.db.immediate(() => {
      this.db.run(
        'UPDATE installations SET approved=?, approved_origins=?, manage_own_items=?, updated_at=? WHERE id=?',
        [JSON.stringify(approved), JSON.stringify(origins), manage ? 1 : 0, this.deps.now(), id],
      );
      this.bumpAcl();
    });
  }

  recordCrash(id: string, at: number, windowMs: number): number[] {
    const row = this.db.get('SELECT crashes FROM installations WHERE id = ?', [id]);
    const all = (row === undefined ? [] : (JSON.parse(String(row.crashes)) as number[])).filter(
      (t) => at - t < windowMs,
    );
    all.push(at);
    this.db.run('UPDATE installations SET crashes = ? WHERE id = ?', [JSON.stringify(all), id]);
    return all;
  }

  /** Removes the installation and everything it stored; items it created stay (owner's data). */
  /**
   * Removes the installation. Its items are kept as ordinary items, or moved to Trash; either way
   * the change goes through the operation pipeline, so it is logged and can be undone.
   */
  uninstall(id: string, deleteItems: boolean): number {
    const owner: Principal = { type: 'user', id: this.userId };
    this.releaseItems(id, owner);
    const rows = this.db.all(
      `SELECT id FROM items WHERE deleted_at IS NULL
         AND (managed_by = ? OR (? = 1 AND source_extension_id = ?))`,
      [id, deleteItems ? 1 : 0, id],
    );
    let removed = 0;
    for (let at = 0; at < rows.length; at += 200) {
      const b = this.builder(owner);
      const ops: Operation[] = [];
      for (const r of rows.slice(at, at + 200)) {
        const item = getItem(this.db, String(r.id));
        if (item === undefined) continue;
        let current = item;
        if (item.managedBy === id) {
          const next: Item = { ...item, managedBy: null, syncMode: 'detached' };
          const patch = b.patchItem(item, next);
          if (patch !== undefined) {
            ops.push(patch);
            current = { ...next, revision: item.revision + 1 };
          }
        }
        if (deleteItems) {
          ops.push(b.deleteItem(current));
          removed++;
        }
      }
      const done = applyOperations(this.deps, owner, ops, { origin: 'ui' });
      if (!done.ok) throw new Error(done.error.message);
    }
    this.db.immediate(() => {
      for (const t of ['extension_secrets', 'ext_jobs', 'ext_connections']) {
        this.db.run(`DELETE FROM ${t} WHERE ext_id = ?`, [id]);
      }
      // What it saved for the person stays with the account, so installing it again finds it.
      this.db.run("DELETE FROM extension_kv WHERE ext_id = ? AND scope <> 'synced'", [id]);
      this.db.run('DELETE FROM installations WHERE id = ?', [id]);
      this.db.run('DELETE FROM grants WHERE json LIKE ?', [`%"installation","id":"${id}"%`]);
      this.bumpAcl();
    });
    return removed;
  }

  /** Provided events leave with their extension; its locked items become editable. */
  private releaseItems(id: string, owner: Principal): void {
    const provided = providedItems(this.db, id);
    const apply = (ops: Operation[], unlock: boolean): void => {
      if (ops.length === 0) return;
      const done = applyOperations(this.deps, owner, ops, { origin: 'system', unlock });
      if (!done.ok) throw new Error(done.error.message);
    };
    for (let at = 0; at < provided.length; at += 200) {
      const b = this.builder(owner);
      const live = provided.slice(at, at + 200).filter((it) => it.deletedAt === undefined);
      apply(
        live.map((it) => b.deleteItem(it)),
        false,
      );
    }
    purgeItems(
      this.db,
      provided.map((it) => it.id),
    );
    removeEmptyProvidedFolders({ deps: this.deps, deviceId: this.deviceId, extId: id }, owner);
    const locked = this.db
      .all('SELECT json FROM items WHERE source_extension_id = ?', [id])
      .map((r) => parseItem(r.json))
      .filter((it) => it.locked === true && !isProvided(it));
    for (let at = 0; at < locked.length; at += 200) {
      const b = this.builder(owner);
      const ops: Operation[] = [];
      for (const it of locked.slice(at, at + 200)) {
        const { locked: _unlocked, ...free } = it;
        const op = b.patchItem(it, free);
        if (op !== undefined) ops.push(op);
      }
      apply(ops, true);
    }
  }

  /**
   * Creates (or reuses) the extension's own directory and grants it exactly what it was approved
   * for there. Runs as the owner, in the owner's transaction. Returns the directory id.
   */
  provisionMount(id: string, displayName: string, approved: readonly Capability[]): string {
    const owner: Principal = { type: 'user', id: this.userId };
    const existing = this.installation(id)?.mountDirectoryId ?? null;
    const dirs = listDirectories(this.db);
    let dirId = existing !== null && dirs.some((d) => d.id === existing) ? existing : null;
    if (dirId === null) {
      // A top-level folder that already carries the name is used as it is, unless another
      // extension already owns it. Names are unique per level without regard to case.
      const wanted = displayName.trim().slice(0, 80).toLowerCase();
      const owned = new Set(
        this.installations()
          .filter((i) => i.id !== id)
          .map((i) => i.mountDirectoryId),
      );
      dirId =
        dirs.find((d) => d.parentId === null && d.name.toLowerCase() === wanted && !owned.has(d.id))
          ?.id ?? null;
    }
    const b = new OpBuilder({
      actor: owner,
      deviceId: this.deviceId,
      groupId: newOpGroupId(this.deps.ids),
      now: this.deps.now(),
      newOpId: () => newOpId(this.deps.ids),
    });
    const ops: Operation[] = [];
    if (dirId === null) {
      const tree = treeOf(listDirectories(this.db, true));
      const taken = new Set(
        dirs.filter((d) => d.parentId === null).map((d) => d.name.toLowerCase()),
      );
      let name = displayName.trim().slice(0, 80);
      for (let n = 2; taken.has(name.toLowerCase()); n++)
        name = `${displayName.trim().slice(0, 74)} ${String(n)}`;
      const now = this.deps.now();
      const dir = {
        id: newDirectoryId(this.deps.ids),
        parentId: null,
        name,
        kind: 'normal' as const,
        sortKey: appendSortKey(tree, null),
        hidden: false,
        ownerScope: { type: 'user' as const, id: this.userId },
        revision: 0,
        createdAt: now,
        updatedAt: now,
      } satisfies Directory;
      dirId = dir.id;
      ops.push(b.createDirectory(dir));
    }
    const levels: [Capability, Level][] = [
      ['items.discover', 'discover'],
      ['items.availability', 'availability'],
      ['items.read.basic', 'read_basic'],
      ['items.read.full', 'read_full'],
      ['items.create', 'create'],
      ['items.update', 'update'],
      ['items.delete', 'delete'],
      ['items.move', 'move'],
      ['directories.manage', 'manage_directories'],
      ['alerts.manage', 'manage_alerts'],
    ];
    const have = this.db
      .all('SELECT json FROM grants')
      .map((r) => JSON.parse(String(r.json)) as Grant);
    for (const [cap, level] of levels) {
      if (!approved.includes(cap)) continue;
      const dup = have.some(
        (g) =>
          g.principal.type === 'installation' &&
          g.principal.id === id &&
          g.resource.type === 'directory' &&
          g.resource.id === dirId &&
          g.level === level &&
          g.effect === 'allow',
      );
      if (dup) continue;
      const g: Grant = {
        id: newGrantId(this.deps.ids),
        principal: { type: 'installation', id: id as never },
        resource: { type: 'directory', id: dirId as DirectoryId },
        level,
        effect: 'allow',
        grantedBy: owner,
        grantedAt: this.deps.now(),
        reason: 'Granted when the extension was installed.',
      };
      ops.push(b.setGrant(null, g));
    }
    if (ops.length > 0) {
      const r = applyOperations(this.deps, owner, ops, { origin: 'ui' });
      if (!r.ok) throw new Error(r.error.message);
    }
    return dirId ?? '';
  }

  private bumpAcl(): void {
    this.db.run("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'acl_version'");
  }

  audit(extId: string, method: string, outcome: 'ok' | 'denied' | 'error', code?: string): void {
    this.db.run('INSERT INTO ext_audit(at, ext_id, method, outcome, code) VALUES (?,?,?,?,?)', [
      this.deps.now(),
      extId,
      method,
      outcome,
      code ?? null,
    ]);
    // Keep the log bounded: the newest 2000 rows per extension.
    this.db.run(
      'DELETE FROM ext_audit WHERE ext_id = ? AND seq <= (SELECT MAX(seq) - 2000 FROM ext_audit WHERE ext_id = ?)',
      [extId, extId],
    );
  }

  auditList(extId: string, limit = 100): unknown[] {
    return this.db.all(
      'SELECT at, method, outcome, code FROM ext_audit WHERE ext_id = ? ORDER BY seq DESC LIMIT ?',
      [extId, limit],
    );
  }

  // ---- storage and secrets ----------------------------------------------------------------------

  private storage(
    extId: string,
    scope: 'local' | 'synced',
    op: string,
    p: { key?: string; value?: unknown; prefix?: string },
  ): ExtResult<unknown> {
    const cap = scope === 'local' ? this.limits.kvTotalLocalBytes : this.limits.kvTotalSyncedBytes;
    switch (op) {
      case 'get': {
        const r = this.db.get(
          'SELECT json FROM extension_kv WHERE ext_id=? AND scope=? AND key=?',
          [extId, scope, p.key ?? ''],
        );
        return ok(r === undefined ? null : (JSON.parse(String(r.json)) as unknown));
      }
      case 'keys':
        return ok(
          this.db
            .all('SELECT key FROM extension_kv WHERE ext_id=? AND scope=? ORDER BY key', [
              extId,
              scope,
            ])
            .map((r) => String(r.key)),
        );
      case 'entries': {
        // Every value at once (one call, not one per key); `prefix` keeps to the keys that start so.
        const out: Record<string, unknown> = {};
        for (const r of this.db.all(
          'SELECT key, json FROM extension_kv WHERE ext_id=? AND scope=? ORDER BY key',
          [extId, scope],
        )) {
          const k = String(r.key);
          if (p.prefix === undefined || k.startsWith(p.prefix)) {
            out[k] = JSON.parse(String(r.json)) as unknown;
          }
        }
        return ok(out);
      }
      case 'delete':
        return this.db.immediate(() => {
          if (scope === 'synced') this.syncRemoved(extId, p.key ?? '');
          this.db.run('DELETE FROM extension_kv WHERE ext_id=? AND scope=? AND key=?', [
            extId,
            scope,
            p.key ?? '',
          ]);
          return ok(null);
        });
      case 'clear':
        return this.db.immediate(() => {
          if (scope === 'synced') this.syncRemoved(extId);
          this.db.run('DELETE FROM extension_kv WHERE ext_id=? AND scope=?', [extId, scope]);
          return ok(null);
        });
      case 'set': {
        const json = JSON.stringify(p.value ?? null);
        const size = Buffer.byteLength(json) + Buffer.byteLength(p.key ?? '');
        if (size > this.limits.kvValueBytes)
          return err(extError('PAYLOAD_TOO_LARGE', 'That value is too large to store.'));
        return this.db.immediate(() => {
          const used = Number(
            this.db.get(
              'SELECT COALESCE(SUM(size),0) AS n FROM extension_kv WHERE ext_id=? AND scope=? AND key<>?',
              [extId, scope, p.key ?? ''],
            )?.n ?? 0,
          );
          if (used + size > cap)
            return err(extError('QUOTA_EXCEEDED', 'This extension has used all of its storage.'));
          if (scope === 'synced') this.syncSet(extId, p.key ?? '', json);
          this.db.run(
            `INSERT INTO extension_kv(ext_id, scope, key, json, size) VALUES (?,?,?,?,?)
             ON CONFLICT(ext_id, scope, key) DO UPDATE SET json=excluded.json, size=excluded.size`,
            [extId, scope, p.key ?? '', json, size],
          );
          return ok(null);
        });
      }
      default:
        break;
    }
    return err(extError('METHOD_NOT_FOUND', 'Unknown storage method.'));
  }

  // ---- what an extension saves for the person (kept with the account) --------------------------
  //
  // `storage.synced` is the person's data that an extension looks after, not the extension's own:
  // it follows the account to every device and survives a sign-out. A change is queued for the
  // server like any other, but only once there is an account to send it to; joining one queues
  // everything that is here (see `SyncData.link`).

  private signedIn(): boolean {
    return this.db.get('SELECT value FROM meta WHERE key = ?', ['sync_user']) !== undefined;
  }

  private queueSync(op: Operation): void {
    this.db.run('INSERT INTO outbox(op_id, created_at, op_json) VALUES (?,?,?)', [
      op.opId,
      op.createdAt,
      JSON.stringify(op),
    ]);
  }

  private syncSet(extId: string, key: string, json: string): void {
    if (!this.signedIn()) return;
    const was = this.db.get(
      "SELECT json FROM extension_kv WHERE ext_id=? AND scope='synced' AND key=?",
      [extId, key],
    );
    if (was !== undefined && String(was.json) === json) return;
    const value = JSON.parse(json) as SavedValue['value'];
    this.queueSync(
      this.builder({ type: 'user', id: this.userId }).setExtData(
        was === undefined
          ? null
          : { extId, key, value: JSON.parse(String(was.json)) as SavedValue['value'] },
        { extId, key, value },
      ),
    );
  }

  /** One key's removal, or (without `key`) every key's. */
  private syncRemoved(extId: string, key?: string): void {
    if (!this.signedIn()) return;
    const rows = this.db.all(
      key === undefined
        ? "SELECT key, json FROM extension_kv WHERE ext_id=? AND scope='synced'"
        : "SELECT key, json FROM extension_kv WHERE ext_id=? AND scope='synced' AND key=?",
      key === undefined ? [extId] : [extId, key],
    );
    const b = this.builder({ type: 'user', id: this.userId });
    for (const r of rows) {
      this.queueSync(
        b.removeExtData({
          extId,
          key: String(r.key),
          value: JSON.parse(String(r.json)) as SavedValue['value'],
        }),
      );
    }
  }

  jobs(): {
    id: string;
    jobId: string;
    nextRunAt: number;
    failures: number;
    lastRunAt: number | null;
  }[] {
    return this.db
      .all('SELECT ext_id, id, next_run_at, failures, last_run_at FROM ext_jobs')
      .map((r) => {
        const row = r as Record<string, unknown>;
        return {
          id: String(row.ext_id),
          jobId: String(row.id),
          nextRunAt: Number(row.next_run_at),
          failures: Number(row.failures),
          lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at),
        };
      });
  }

  jobPut(
    extId: string,
    jobId: string,
    s: { nextRunAt: number; failures: number; lastRunAt: number | null },
  ): void {
    this.db.run(
      `INSERT INTO ext_jobs (ext_id, id, spec, next_run_at, failures, last_run_at) VALUES (?, ?, '', ?, ?, ?)
       ON CONFLICT (ext_id, id) DO UPDATE SET next_run_at = excluded.next_run_at,
         failures = excluded.failures, last_run_at = excluded.last_run_at`,
      [extId, jobId, s.nextRunAt, s.failures, s.lastRunAt],
    );
  }

  jobRemove(extId: string, jobId: string): void {
    this.db.run('DELETE FROM ext_jobs WHERE ext_id = ? AND id = ?', [extId, jobId]);
  }

  secretPut(extId: string, key: string, blob: Uint8Array): void {
    this.db.run(
      'INSERT INTO extension_secrets(ext_id,key,blob) VALUES (?,?,?) ON CONFLICT(ext_id,key) DO UPDATE SET blob=excluded.blob',
      [extId, key, blob],
    );
  }
  secretGet(extId: string, key: string): Uint8Array | undefined {
    const r = this.db.get('SELECT blob FROM extension_secrets WHERE ext_id=? AND key=?', [
      extId,
      key,
    ]);
    return r === undefined ? undefined : (r.blob as Uint8Array);
  }
  secretDelete(extId: string, key: string): void {
    this.db.run('DELETE FROM extension_secrets WHERE ext_id=? AND key=?', [extId, key]);
  }

  // ---- the call ---------------------------------------------------------------------------------

  /** Runs one data/storage method. Re-checks status and capability from the database first. */
  call(extId: string, method: string, params: unknown): ExtResult<unknown> {
    const inst = this.installation(extId);
    if (inst === undefined)
      return err(extError('EXTENSION_DISABLED', 'This extension is not installed.'));
    if (inst.status !== 'active')
      return err(extError('EXTENSION_DISABLED', 'This extension is not active.'));
    const def = METHODS[method as MethodName] as { requires: readonly Capability[] } | undefined;
    if (def === undefined) return err(extError('METHOD_NOT_FOUND', 'Unknown method.'));
    if (def.requires.length > 0 && !def.requires.some((c) => inst.approved.includes(c))) {
      return err(
        extError('CAPABILITY_MISSING', 'This extension has not been given that permission.', {
          capability: def.requires[0],
        }),
      );
    }
    if (asksToLock(method, params) && !inst.approved.includes('items.lock')) {
      return err(
        extError('CAPABILITY_MISSING', 'This extension has not been allowed to lock its events.', {
          capability: 'items.lock',
        }),
      );
    }
    const actor: Principal = { type: 'installation', id: extId as never };
    const p = params as Record<string, unknown>;
    if (isStorage(method)) {
      const [, scope, op] = method.split('.');
      return this.storage(extId, scope as 'local' | 'synced', op ?? '', p);
    }
    switch (method) {
      case 'items.get':
        return this.itemsGet(actor, String(p.id));
      case 'items.query':
        return this.itemsQuery(actor, p);
      case 'occurrences.query':
        return this.occurrences(
          actor,
          p as { start: string; end: string; directoryIds?: string[]; limit?: number },
        );
      case 'items.create':
        return this.itemsCreate(actor, inst, p as unknown as ItemInput);
      case 'items.update':
        return this.itemsUpdate(
          actor,
          String(p.id),
          p.patch as ItemPatch,
          p.expectedRevision as number | undefined,
        );
      case 'items.upsert':
        return this.upsertOne(actor, inst, p as { externalId: string; item: ItemInput });
      case 'items.upsertMany':
        return this.upsertMany(
          actor,
          inst,
          p as { items: { externalId: string; item: ItemInput }[]; atomic?: boolean },
        );
      case 'items.delete':
        return this.batch(
          actor,
          p.ids as string[],
          (b, it) => (it.deletedAt === undefined ? b.deleteItem(it) : undefined),
          'deleted',
        );
      case 'items.restore':
        return this.batch(
          actor,
          p.ids as string[],
          (b, it) => (it.deletedAt === undefined ? undefined : b.restoreItem(it)),
          'restored',
        );
      case 'items.move':
        return this.batch(
          actor,
          p.ids as string[],
          (b, it) =>
            it.directoryId === p.directoryId
              ? undefined
              : b.moveItem(it, p.directoryId as DirectoryId | null),
          'moved',
        );
      case 'provided.set':
        return this.providedSet(
          actor,
          inst,
          p as { collection: string; events: ProvidedEvent[]; allowEmpty?: boolean },
        );
      case 'items.changesSince':
        return this.changesSince(actor, Number(p.cursor));
      case 'directories.list':
        return this.directoriesList(actor);
      case 'directories.get':
        return this.directoryGet(actor, String(p.id));
      case 'directories.create':
        return this.directoryCreate(actor, p as { parentId?: string | null; name: string });
      case 'directories.rename':
        return this.directoryOp(actor, String(p.id), (b, d) =>
          b.renameDirectory(d, String(p.name).trim()),
        );
      case 'directories.move':
        return this.directoryMove(actor, String(p.id), p.parentId as string | null);
      case 'availability.query':
        return this.availability(actor, String(p.start), String(p.end));
      case 'availability.findFreeSlots':
        return this.freeSlots(
          actor,
          p as { start: string; end: string; minutes: number; limit?: number },
        );
      case 'alerts.list':
        return this.alertsList(actor, extId, String(p.itemId));
      case 'alerts.set':
        return this.alertsSet(
          actor,
          extId,
          String(p.itemId),
          p.alerts as Record<string, unknown>[],
        );
      case 'recurrence.skipOccurrence':
        return this.exception(actor, String(p.seriesId), String(p.recurrenceId), null);
      case 'recurrence.overrideOccurrence':
        return this.exception(
          actor,
          String(p.seriesId),
          String(p.recurrenceId),
          p.changes as Record<string, unknown>,
        );
      case 'settings.get':
        return prefs.settingGet(this.db, extId, String(p.key));
      case 'settings.getAll':
        return ok(prefs.settingsAll(this.db, extId));
      case 'settings.update':
        return prefs.settingUpdate(this.db, extId, String(p.key), p.value);
      case 'scheduler.register':
        return prefs.jobRegister(this.db, extId, {
          requires: 'none',
          runOn: 'any',
          ...(p as { id: string; every: string }),
        });
      case 'scheduler.cancel':
        return prefs.jobCancel(this.db, extId, String(p.id));
      case 'scheduler.list':
        return ok(prefs.jobsList(this.db, extId));
      case 'notifications.schedule':
        return prefs.notificationSchedule(this.db, extId, p as unknown as prefs.Scheduled);
      case 'notifications.cancel':
        return prefs.notificationCancel(this.db, extId, String(p.key));
      case 'notifications.list':
        return ok(prefs.notificationList(this.db, extId));
      default:
        break;
    }
    return err(extError('METHOD_NOT_FOUND', `${method} is not available.`));
  }

  // ---- helpers ----------------------------------------------------------------------------------

  private providedSet(
    actor: Principal,
    inst: InstallationRow,
    p: {
      collection: string;
      events: ProvidedEvent[];
      allowEmpty?: boolean;
      folder?: string;
      folderColor?: 'auto';
      place?: string;
      bringBack?: boolean;
    },
  ): ExtResult<unknown> {
    // Asked to bring things back while the extension's own folder is in the Trash: take that out
    // first, with what went in with it, so the events return to where they were.
    if (p.bringBack === true) this.restoreMount(inst);
    return setProvided(
      {
        deps: this.deps,
        userId: this.userId,
        deviceId: this.deviceId,
        extId: inst.id,
        mountDirectoryId: this.liveMount(inst) ?? this.remount(inst),
        places: placesOf(this.manifestOf(inst.id)),
        trashedByExtension: (item) => this.trashedBy(actor, item),
        allowed: () => {
          const now = this.installation(inst.id);
          return now?.status === 'active' && now.approved.includes('items.provide');
        },
      },
      p.collection,
      p.events,
      p.allowEmpty === true,
      p.folder,
      p.folderColor,
      p.bringBack === true,
      p.place,
    );
  }

  /** Takes the extension's own folder out of the Trash, with everything that went in with it. */
  private restoreMount(inst: InstallationRow): void {
    const id = inst.mountDirectoryId;
    if (id === null) return;
    const all = listDirectories(this.db, true);
    const mount = all.find((d) => d.id === id);
    if (mount?.deletedAt === undefined) return;
    const tree = treeOf(all);
    const under = new Set<string>([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const d of all)
        if (d.parentId !== null && under.has(d.parentId) && !under.has(d.id)) {
          under.add(d.id);
          grew = true;
        }
    }
    const ids = [...under];
    const items: Item[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of this.db.all(
        `SELECT json FROM items WHERE directory_id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NOT NULL`,
        chunk,
      ))
        items.push(parseItem(r.json));
    }
    const plan = planRestore(tree, items, mount.id);
    if (!plan.ok) return;
    const owner: Principal = { type: 'user', id: this.userId };
    applyOperations(this.deps, owner, [this.builder(owner).restoreDirectory(mount, plan.value)], {
      origin: 'system',
    });
  }

  // ---- places -----------------------------------------------------------------------------------

  /** The places an extension lists, with where each goes now and how many events are there. */
  placeStates(id: string): PlaceState[] {
    const inst = this.installation(id);
    if (inst === undefined) return [];
    const defs = placesOf(this.manifestOf(id));
    const dirs = listDirectories(this.db);
    const nameOf = (dirId: string | null): string[] => {
      const out: string[] = [];
      for (let cur = dirId; cur !== null;) {
        const d = dirs.find((x) => x.id === cur);
        if (d === undefined) break;
        out.unshift(d.name);
        cur = d.parentId;
      }
      return out;
    };
    const mount = this.liveMount(inst);
    const mountName = (
      this.manifestOf(id) as { contributes?: { mount?: { displayName?: unknown } } } | null
    )?.contributes?.mount?.displayName;
    return [...defs.values()].map((def) => {
      const chosen = chosenPlace(this.db, id, def.id);
      const remembered = rememberedFolder(this.db, `place_dir:${id}:${def.id}`);
      const rememberedLive =
        typeof remembered === 'string' && dirs.some((d) => d.id === remembered)
          ? remembered
          : undefined;
      const where = chosen !== undefined ? chosen : rememberedLive;
      const count =
        where === undefined
          ? 0
          : Number(
              this.db.get(
                `SELECT COUNT(*) AS n FROM items WHERE source_extension_id = ? AND deleted_at IS NULL AND ${
                  where === null ? 'directory_id IS NULL' : 'directory_id = ?'
                }`,
                where === null ? [id] : [id, where],
              )?.n ?? 0,
            );
      const base = typeof mountName === 'string' ? nameOf(mount).concat() : [];
      return {
        id: def.id,
        title: def.title,
        isDefault: chosen === undefined,
        dirId: where === undefined ? null : where,
        // Where it is, or where it will be made when its first event arrives.
        path: where !== undefined ? nameOf(where) : [...(base.length > 0 ? base : []), ...def.path],
        count,
      };
    });
  }

  /**
   * Sends a place somewhere else: a folder (`dirId`), the top level (`null`) or back to its default
   * (`'default'`). With `move`, what is in the old folder goes along: every event there, or only
   * this extension's with `onlyOwn`.
   */
  setPlace(
    id: string,
    place: string,
    to: { dirId: string | null; move: boolean; onlyOwn: boolean },
  ): ExtResult<{ moved: number }> {
    const inst = this.installation(id);
    const def = placesOf(this.manifestOf(id)).get(place);
    if (inst === undefined || def === undefined) {
      return err(extError('NOT_FOUND', 'That place is not there.'));
    }
    const dirs = listDirectories(this.db);
    if (to.dirId !== null && to.dirId !== 'default' && !dirs.some((d) => d.id === to.dirId)) {
      return err(extError('NOT_FOUND', 'That folder is not there any more.'));
    }
    const ctx = {
      deps: this.deps,
      deviceId: this.deviceId,
      extId: id,
      userId: this.userId,
      mountDirectoryId: this.liveMount(inst) ?? this.remount(inst),
    };
    const remembered = rememberedFolder(this.db, `place_dir:${id}:${place}`);
    const chosen = chosenPlace(this.db, id, place);
    const from: string | null | undefined =
      chosen !== undefined
        ? chosen
        : typeof remembered === 'string' && dirs.some((d) => d.id === remembered)
          ? remembered
          : undefined;
    choosePlace(this.db, id, place, to.dirId === 'default' ? undefined : to.dirId);
    let target: string | null;
    if (to.dirId === 'default') {
      const made = resolvePlace(ctx, def);
      if (!made.ok) return made;
      target = made.value;
    } else target = to.dirId;
    if (!to.move || from === undefined || from === target) return ok({ moved: 0 });

    // From the top level only this extension's own events can be told apart.
    const onlyOwn = to.onlyOwn || from === null;
    const rows = this.db.all(
      `SELECT json FROM items WHERE deleted_at IS NULL AND ${
        from === null ? 'directory_id IS NULL' : 'directory_id = ?'
      }${onlyOwn ? ' AND source_extension_id = ?' : ''}`,
      [...(from === null ? [] : [from]), ...(onlyOwn ? [id] : [])],
    );
    const owner: Principal = { type: 'user', id: this.userId };
    let moved = 0;
    for (let at = 0; at < rows.length; at += 200) {
      const b = this.builder(owner);
      const ops = rows
        .slice(at, at + 200)
        .map((r) => parseItem(r.json))
        .map((it) => b.moveItem(it, target as DirectoryId | null));
      const done = applyOperations(this.deps, owner, ops, { origin: 'system', unlock: true });
      if (!done.ok) return err(done.error as ExtError);
      moved += ops.length;
    }
    return ok({ moved });
  }

  private manifestOf(id: string): unknown {
    const raw = this.db.get('SELECT manifest FROM installations WHERE id = ?', [id])?.manifest;
    try {
      return typeof raw === 'string' ? (JSON.parse(raw) as unknown) : null;
    } catch {
      return null;
    }
  }

  /**
   * The extension's own folder was deleted: make it again (the person's folders are never put at
   * the top level for it) and remember the new one. Extensions with no folder of their own stay at
   * the top level.
   */
  private remount(inst: InstallationRow): string | null {
    if (inst.mountDirectoryId === null) return null;
    const name = (
      this.manifestOf(inst.id) as { contributes?: { mount?: { displayName?: unknown } } } | null
    )?.contributes?.mount?.displayName;
    if (typeof name !== 'string') return null;
    const id = this.provisionMount(inst.id, name, inst.approved);
    this.db.run('UPDATE installations SET mount_directory_id = ? WHERE id = ?', [id, inst.id]);
    return id;
  }

  /** The extension's own directory, or the top level if the owner deleted it. */
  private liveMount(inst: InstallationRow): string | null {
    const id = inst.mountDirectoryId;
    if (id === null) return null;
    return listDirectories(this.db).some((d) => d.id === id) ? id : null;
  }

  private builder(actor: Principal): OpBuilder {
    return new OpBuilder({
      actor,
      deviceId: this.deviceId,
      groupId: newOpGroupId(this.deps.ids),
      now: this.deps.now(),
      newOpId: () => newOpId(this.deps.ids),
    });
  }

  private write(actor: Principal, ops: Operation[]): ExtResult<null> {
    if (ops.length === 0) return ok(null);
    const r = applyOperations(this.deps, actor, ops, {
      origin: 'extension',
      authorize: (db, before, o) => {
        // Alert and exception ops do not load their item; the permission check needs it.
        const items = new Map(before.items);
        for (const op of o) {
          const id = ownerItemOf(op);
          const it = id === undefined || items.has(id) ? undefined : getItem(db, id);
          if (it !== undefined) items.set(it.id, it);
        }
        const trash = new Set(
          [...items.values()].filter((it) => this.trashedBy(actor, it)).map((it) => it.id),
        );
        const ctx = loadAclContext(db, this.deps.now());
        return authorizeOps(ctx, actor, { ...before, items }, o, trash);
      },
    });
    return r.ok ? ok(null) : err(r.error as ExtError);
  }

  /** Whether this extension is the one that put the item in the Trash. */
  private trashedBy(actor: Principal, item: Item): boolean {
    if (item.deletedAt === undefined || actor.type !== 'installation') return false;
    const row = this.db.get(
      "SELECT op_json FROM oplog WHERE entity_id = ? AND kind = 'item.delete' ORDER BY seq DESC LIMIT 1",
      [item.id],
    );
    if (row === undefined) return false;
    const op = JSON.parse(String(row.op_json)) as Operation;
    return (
      op.kind === 'item.delete' &&
      op.payload.deletedAt === item.deletedAt &&
      op.actor.type === 'installation' &&
      op.actor.id === actor.id
    );
  }

  private view(
    actor: Principal,
    ctx: ReturnType<typeof loadAclContext>,
    it: Item,
  ): ProjectedItem | null {
    const level = effectiveReadLevel(ctx, actor, it);
    return level === null
      ? null
      : project(it, level, actor.type === 'installation' ? actor.id : null);
  }

  private itemsGet(actor: Principal, id: string): ExtResult<unknown> {
    const it = getItem(this.db, id);
    const ctx = loadAclContext(this.db, this.deps.now());
    const v = it === undefined || it.deletedAt !== undefined ? null : this.view(actor, ctx, it);
    return v === null ? err(extError('NOT_FOUND', 'That item does not exist.')) : ok(v);
  }

  private itemsQuery(actor: Principal, q: QueryOptions): ExtResult<unknown> {
    const ctx = loadAclContext(this.db, this.deps.now());
    const ns = (actor as { id: string }).id;
    const limit = q.limit ?? 100;
    const offset = q.cursor === undefined ? 0 : Math.max(0, Number.parseInt(q.cursor, 10) || 0);
    const out: ProjectedItem[] = [];
    // One more than the page is enough to know whether there is a next one.
    const full = (): boolean => out.length > offset + limit;
    const take = (items: readonly Item[]): void => {
      for (const it of items) {
        if (full()) return;
        if (q.managedOnly === true && it.managedBy !== ns) continue;
        const v = this.view(actor, ctx, it);
        if (v !== null) out.push(v);
      }
    };
    if (q.window !== undefined) {
      const r = queryWindow(
        this.db,
        {
          start: q.window.start as Instant,
          end: q.window.end as Instant,
          viewerZone: 'UTC' as never,
          directoryIds: q.directoryIds ?? null,
          ...(q.filter === undefined ? {} : { query: q.filter }),
        },
        this.deps.now(),
      );
      const seen = new Map<string, Item>();
      for (const e of r.entries)
        if (!seen.has(e.item.id)) seen.set(e.item.id, getItem(this.db, e.item.id) ?? e.item);
      take([...seen.values()]);
    } else {
      const where: string[] = ['deleted_at IS NULL'];
      const args: (string | number)[] = [];
      if (q.managedOnly === true) {
        where.push('managed_by = ?');
        args.push(ns);
      }
      if (q.semanticTypes !== undefined && q.semanticTypes.length > 0) {
        where.push(`semantic_type IN (${q.semanticTypes.map(() => '?').join(',')})`);
        args.push(...q.semanticTypes);
      }
      const want =
        q.directoryIds === undefined
          ? null
          : closure(ctx, q.directoryIds, q.includeDescendants !== false);
      const spec =
        q.filter !== undefined && q.filter.trim() !== ''
          ? specFor(q.filter, 'UTC' as never, this.deps.now(), listDirectories(this.db), 1)
          : null;
      // Read in chunks so a small page does not parse the whole calendar.
      const chunk = 200;
      for (let from = 0; !full(); from += chunk) {
        const rows = this.db.all(
          `SELECT json FROM items WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ? OFFSET ?`,
          [...args, chunk, from],
        );
        let items = rows.map((r) => parseItem(r.json));
        if (want !== null)
          items = items.filter((i) => i.directoryId !== null && want.has(i.directoryId));
        if (spec !== null) items = items.filter((i) => evaluate(i, spec, {}));
        take(items);
        if (rows.length < chunk) break;
      }
    }
    const page = out.slice(offset, offset + limit);
    const next = offset + limit < out.length ? String(offset + limit) : null;
    return ok({ items: page, nextCursor: next });
  }

  private occurrences(
    actor: Principal,
    q: { start: string; end: string; directoryIds?: string[]; limit?: number },
  ): ExtResult<unknown> {
    const ctx = loadAclContext(this.db, this.deps.now());
    const r = queryWindow(
      this.db,
      {
        start: q.start as Instant,
        end: q.end as Instant,
        viewerZone: 'UTC' as never,
        directoryIds: q.directoryIds ?? null,
      },
      this.deps.now(),
    );
    const out: unknown[] = [];
    for (const e of r.entries) {
      const v = this.view(actor, ctx, e.item);
      if (v === null) continue;
      out.push(e.series === undefined ? { item: v } : { item: v, series: e.series });
      if (out.length >= (q.limit ?? 500)) break;
    }
    return ok({ occurrences: out, truncated: r.truncated });
  }

  private availability(actor: Principal, start: string, end: string): ExtResult<unknown> {
    const ctx = loadAclContext(this.db, this.deps.now());
    const r = queryWindow(
      this.db,
      {
        start: start as Instant,
        end: end as Instant,
        viewerZone: 'UTC' as never,
        directoryIds: null,
      },
      this.deps.now(),
    );
    const out: ProjectedItem[] = [];
    for (const e of r.entries) {
      const level = effectiveReadLevel(ctx, actor, e.item);
      if (level === null || level === 'discover') continue;
      out.push(project(e.item, 'availability', null));
    }
    return ok({ busy: out });
  }

  /** Free time, computed only from the busy time this extension may see. */
  private freeSlots(
    actor: Principal,
    q: { start: string; end: string; minutes: number; limit?: number },
  ): ExtResult<unknown> {
    const seen = this.availability(actor, q.start, q.end);
    if (!seen.ok) return seen;
    const { busy } = seen.value as { busy: Item[] };
    const slots = findFreeSlots(
      busyIntervals(busy),
      { start: q.start as Instant, end: q.end as Instant },
      { minDurationMs: q.minutes * 60_000, zone: 'UTC' as never },
    );
    return ok({ slots: slots.slice(0, q.limit ?? 20) });
  }

  /** The item if the extension may know it exists; otherwise the same answer as a missing one. */
  private known(actor: Principal, id: string): ExtResult<Item> {
    const it = getItem(this.db, id);
    const ctx = loadAclContext(this.db, this.deps.now());
    return it === undefined || it.deletedAt !== undefined || this.view(actor, ctx, it) === null
      ? err(extError('NOT_FOUND', 'That item does not exist.'))
      : ok(it);
  }

  private alertsOf(itemId: string): Alert[] {
    return this.db
      .all('SELECT json FROM alerts WHERE item_id = ?', [itemId])
      .map((r) => JSON.parse(String(r.json)) as Alert);
  }

  /** An extension sees and changes only the alerts it added itself. */
  private alertsList(actor: Principal, extId: string, itemId: string): ExtResult<unknown> {
    const item = this.known(actor, itemId);
    if (!item.ok) return item;
    return ok(this.alertsOf(itemId).filter((a) => a.installationId === extId));
  }

  private alertsSet(
    actor: Principal,
    extId: string,
    itemId: string,
    wanted: readonly Record<string, unknown>[],
  ): ExtResult<unknown> {
    const item = this.known(actor, itemId);
    if (!item.ok) return item;
    const next: Alert[] = [];
    for (const w of wanted) {
      const parsed = AlertSchema.safeParse({
        channels: ['desktop'],
        persistent: false,
        enabled: true,
        ...w,
        id: newAlertId(this.deps.ids),
        itemId,
        source: 'extension',
        installationId: extId,
      });
      if (!parsed.success) return err(extError('VALIDATION_FAILED', 'An alert is not valid.'));
      next.push(parsed.data);
    }
    const b = this.builder(actor);
    const ops: Operation[] = [
      ...this.alertsOf(itemId)
        .filter((a) => a.installationId === extId)
        .map((a) => b.removeAlert(a)),
      ...next.map((a) => b.upsertAlert(null, a)),
    ];
    const w = this.write(actor, ops);
    return w.ok ? ok(next) : w;
  }

  /** `changes === null` skips the occurrence; otherwise it is overridden. */
  private exception(
    actor: Principal,
    seriesId: string,
    recurrenceId: string,
    changes: Record<string, unknown> | null,
  ): ExtResult<unknown> {
    const series = this.known(actor, seriesId);
    if (!series.ok) return series;
    if (series.value.recurrence === undefined) {
      return err(extError('VALIDATION_FAILED', 'That item does not repeat.'));
    }
    const before =
      (exceptionsFor(this.db, [seriesId]).get(series.value.id) ?? []).find(
        (e) => e.recurrenceId === recurrenceId,
      ) ?? null;
    const parsed = RecurrenceExceptionSchema.safeParse({
      seriesId,
      recurrenceId,
      revision: before === null ? 0 : before.revision + 1,
      ...(changes === null
        ? { kind: 'cancelled' }
        : { kind: 'override', override: { ...before?.override, ...changes } }),
    });
    if (!parsed.success) {
      return err(extError('VALIDATION_FAILED', 'That change is not allowed for one occurrence.'));
    }
    const w = this.write(actor, [this.builder(actor).upsertException(before, parsed.data)]);
    return w.ok ? ok(null) : w;
  }

  private buildItem(inst: InstallationRow, input: ItemInput): Item {
    const now = this.deps.now();
    const ns = inst.id;
    const { externalId, metadata, metadataVisibility, managed, locked, ...fields } = input;
    return {
      ...(locked === true ? { locked: true } : {}),
      tags: [],
      availability: 'busy',
      priority: 2,
      status: 'planned',
      semanticType: 'event',
      ...fields,
      directoryId: input.directoryId ?? inst.mountDirectoryId ?? null,
      id: newItemId(this.deps.ids),
      ownerScope: { type: 'user', id: this.userId },
      createdBy: { type: 'installation', id: ns },
      source: {
        kind: 'extension',
        extensionId: ns,
        ...(externalId === undefined ? {} : { externalId }),
      },
      managedBy: managed === true && inst.manageOwnItems ? ns : null,
      syncMode: 'none',
      metadata:
        metadata === undefined
          ? {}
          : { [ns]: { visibility: metadataVisibility ?? 'private', data: metadata } },
      revision: 0,
      createdAt: now,
      updatedAt: now,
    } as unknown as Item;
  }

  private patched(before: Item, patch: ItemPatch | ItemInput, ns: string): Item {
    const next: Record<string, unknown> = { ...before };
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'metadata' || k === 'metadataVisibility' || k === 'externalId' || k === 'managed')
        continue;
      if (v === null || (k === 'locked' && v === false)) Reflect.deleteProperty(next, k);
      else if (v !== undefined) next[k] = v;
    }
    const md = (patch as { metadata?: Record<string, unknown> }).metadata;
    if (md !== undefined) {
      const vis =
        (patch as { metadataVisibility?: 'private' | 'public' }).metadataVisibility ??
        before.metadata[ns]?.visibility ??
        'private';
      next.metadata = { ...before.metadata, [ns]: { visibility: vis, data: md } };
    }
    return next as unknown as Item;
  }

  private itemsCreate(
    actor: Principal,
    inst: InstallationRow,
    input: ItemInput,
  ): ExtResult<unknown> {
    const item = this.buildItem(inst, input);
    const w = this.write(actor, [this.builder(actor).createItem(item)]);
    if (!w.ok) return w;
    return this.written(actor, item.id);
  }

  /** What a successful write returns: the item, or only its id if the caller may not read it. */
  private written(actor: Principal, id: string): ExtResult<unknown> {
    const read = this.itemsGet(actor, id);
    return read.ok ? read : ok({ id });
  }

  private itemsUpdate(
    actor: Principal,
    id: string,
    patch: ItemPatch,
    expected: number | undefined,
  ): ExtResult<unknown> {
    const before = getItem(this.db, id);
    const ctx = loadAclContext(this.db, this.deps.now());
    if (
      before === undefined ||
      before.deletedAt !== undefined ||
      !resolve(ctx, actor, before, 'discover').allowed
    ) {
      return err(extError('NOT_FOUND', 'That item does not exist.'));
    }
    const base = expected === undefined ? before : { ...before, revision: expected };
    const op = this.builder(actor).patchItem(
      base,
      this.patched(before, patch, (actor as { id: string }).id),
    );
    if (op === undefined) return this.itemsGet(actor, id);
    const w = this.write(actor, [op]);
    return w.ok ? this.itemsGet(actor, id) : w;
  }

  private findByExternal(extId: string, externalId: string): Item | undefined {
    const r = this.db.get(
      'SELECT json FROM items WHERE source_extension_id = ? AND source_external_id = ?',
      [extId, externalId],
    );
    return r === undefined ? undefined : parseItem(r.json);
  }

  /** Ops for one upsert, and which bucket it lands in. */
  private upsertOps(
    inst: InstallationRow,
    e: { externalId: string; item: ItemInput },
    b: OpBuilder,
  ): { ops: Operation[]; kind: 'created' | 'updated' | 'unchanged'; id: string } {
    const existing = this.findByExternal(inst.id, e.externalId);
    if (existing === undefined) {
      const item = this.buildItem(inst, { ...e.item, externalId: e.externalId });
      return { ops: [b.createItem(item)], kind: 'created', id: item.id };
    }
    const ops: Operation[] = [];
    let base = existing;
    if (existing.deletedAt !== undefined) {
      // What the person deleted stays deleted.
      if (!this.trashedBy({ type: 'installation', id: inst.id } as Principal, existing)) {
        return { ops, kind: 'unchanged', id: existing.id };
      }
      ops.push(b.restoreItem(existing));
      base = { ...existing, deletedAt: undefined };
    }
    const op = b.patchItem(base, this.patched(base, e.item, inst.id));
    if (op !== undefined) ops.push(op);
    return { ops, kind: ops.length === 0 ? 'unchanged' : 'updated', id: existing.id };
  }

  private upsertOne(
    actor: Principal,
    inst: InstallationRow,
    e: { externalId: string; item: ItemInput },
  ): ExtResult<unknown> {
    const r = this.upsertMany(actor, inst, { items: [e], atomic: true });
    if (!r.ok) return r;
    const v = r.value as {
      created: string[];
      updated: string[];
      unchanged: string[];
      failed: { error: { code: string; message: string } }[];
    };
    const f = v.failed[0];
    if (f !== undefined) return err(extError(f.error.code as never, f.error.message));
    return this.written(actor, v.created[0] ?? v.updated[0] ?? v.unchanged[0] ?? '');
  }

  private upsertMany(
    actor: Principal,
    inst: InstallationRow,
    p: { items: { externalId: string; item: ItemInput }[]; atomic?: boolean },
  ): ExtResult<unknown> {
    if (p.items.length > this.limits.maxUpsertMany)
      return err(extError('PAYLOAD_TOO_LARGE', 'Too many items in one call.'));
    const result = {
      created: [] as string[],
      updated: [] as string[],
      unchanged: [] as string[],
      failed: [] as { index: number; error: { code: string; message: string } }[],
    };
    const seen = new Set<string>();
    const plan: {
      index: number;
      ops: Operation[];
      kind: 'created' | 'updated' | 'unchanged';
      id: string;
    }[] = [];
    p.items.forEach((e, index) => {
      if (seen.has(e.externalId)) {
        result.failed.push({
          index,
          error: { code: 'VALIDATION_FAILED', message: 'Duplicate externalId in one call.' },
        });
        return;
      }
      seen.add(e.externalId);
      plan.push({ index, ...this.upsertOps(inst, e, this.builder(actor)) });
    });
    // One group for the whole batch keeps it a single undoable/auditable step.
    const group = newOpGroupId(this.deps.ids);
    const regroup = (ops: Operation[]): Operation[] => ops.map((o) => ({ ...o, groupId: group }));
    const all = regroup(plan.flatMap((x) => x.ops));
    const first = this.write(actor, all);
    if (first.ok) {
      for (const x of plan) result[x.kind].push(x.id);
      return ok(result);
    }
    if (p.atomic === true) {
      if (result.failed.length === 0 && plan.length === 1) {
        result.failed.push({
          index: plan[0]?.index ?? 0,
          error: { code: first.error.code, message: first.error.message },
        });
      } else {
        return first;
      }
      return ok(result);
    }
    for (const x of plan) {
      const w = this.write(
        actor,
        regroup(x.ops).map((o) => ({ ...o, groupId: newOpGroupId(this.deps.ids) })),
      );
      if (w.ok) result[x.kind].push(x.id);
      else
        result.failed.push({
          index: x.index,
          error: { code: w.error.code, message: w.error.message },
        });
    }
    return ok(result);
  }

  private batch(
    actor: Principal,
    ids: string[],
    make: (b: OpBuilder, it: Item) => Operation | undefined,
    key: string,
  ): ExtResult<unknown> {
    const b = this.builder(actor);
    const ops: Operation[] = [];
    const ctx = loadAclContext(this.db, this.deps.now());
    for (const id of ids) {
      const it = getItem(this.db, id);
      const seen =
        it !== undefined && this.trashedBy(actor, it) ? { ...it, deletedAt: undefined } : it;
      if (it === undefined || seen === undefined || !resolve(ctx, actor, seen, 'discover').allowed)
        return err(extError('NOT_FOUND', 'That item does not exist.'));
      const op = make(b, it);
      if (op !== undefined) ops.push(op);
    }
    const w = this.write(actor, ops);
    return w.ok ? ok({ [key]: ops.length }) : w;
  }

  private changesSince(actor: Principal, cursor: number): ExtResult<unknown> {
    const ctx = loadAclContext(this.db, this.deps.now());
    const rows = this.db.all(
      "SELECT seq, entity_id FROM oplog WHERE seq > ? AND entity_type = 'item' ORDER BY seq LIMIT 1000",
      [cursor],
    );
    const upserted = new Set<string>();
    const removed = new Set<string>();
    let next = cursor;
    for (const r of rows) {
      next = Number(r.seq);
      const id = String(r.entity_id);
      const it = getItem(this.db, id);
      if (it === undefined) continue;
      const visible = { ...it, deletedAt: undefined } as unknown as Item;
      if (!resolve(ctx, actor, visible, 'discover').allowed) continue;
      if (it.deletedAt !== undefined) {
        upserted.delete(id);
        removed.add(id);
      } else {
        removed.delete(id);
        upserted.add(id);
      }
    }
    const items: ProjectedItem[] = [];
    for (const id of upserted) {
      const it = getItem(this.db, id);
      const v = it === undefined ? null : this.view(actor, ctx, it);
      if (v !== null) items.push(v);
    }
    return ok({ items, removed: [...removed], cursor: next, more: rows.length === 1000 });
  }

  private visibleDirs(actor: Principal): Directory[] {
    const ctx = loadAclContext(this.db, this.deps.now());
    return listDirectories(this.db).filter(
      (d) => resolveInDirectory(ctx, actor, d.id, 'discover').allowed,
    );
  }

  private directoriesList(actor: Principal): ExtResult<unknown> {
    return ok({ directories: this.visibleDirs(actor).map(dirDto) });
  }

  private directoryGet(actor: Principal, id: string): ExtResult<unknown> {
    const d = this.visibleDirs(actor).find((x) => x.id === id);
    return d === undefined
      ? err(extError('NOT_FOUND', 'That directory does not exist.'))
      : ok(dirDto(d));
  }

  private directoryCreate(
    actor: Principal,
    p: { parentId?: string | null; name: string },
  ): ExtResult<unknown> {
    const inst = this.installation((actor as { id: string }).id);
    const parent = (
      p.parentId === undefined ? (inst?.mountDirectoryId ?? null) : p.parentId
    ) as DirectoryId | null;
    const tree = treeOf(listDirectories(this.db, true));
    const now = this.deps.now();
    const dir = {
      id: newDirectoryId(this.deps.ids),
      parentId: parent,
      name: p.name.trim(),
      kind: 'normal' as const,
      sortKey: appendSortKey(tree, parent),
      hidden: false,
      ownerScope: { type: 'user' as const, id: this.userId },
      revision: 0,
      createdAt: now,
      updatedAt: now,
    } satisfies Directory;
    const w = this.write(actor, [this.builder(actor).createDirectory(dir)]);
    return w.ok ? ok(dirDto(dir)) : w;
  }

  private directoryOp(
    actor: Principal,
    id: string,
    make: (b: OpBuilder, d: Directory) => Operation,
  ): ExtResult<unknown> {
    const d = listDirectories(this.db).find((x) => x.id === id);
    if (d === undefined) return err(extError('NOT_FOUND', 'That directory does not exist.'));
    const w = this.write(actor, [make(this.builder(actor), d)]);
    return w.ok ? ok(null) : w;
  }

  private directoryMove(actor: Principal, id: string, parentId: string | null): ExtResult<unknown> {
    const tree = treeOf(listDirectories(this.db, true));
    return this.directoryOp(actor, id, (b, d) =>
      b.moveDirectory(
        d,
        parentId as DirectoryId | null,
        appendSortKey(tree, parentId as DirectoryId | null),
      ),
    );
  }
}

const dirDto = (d: Directory): Record<string, unknown> => ({
  id: d.id,
  parentId: d.parentId,
  name: d.name,
  ...(d.color === undefined ? {} : { color: d.color }),
  ...(d.icon === undefined ? {} : { icon: d.icon }),
});

function closure(
  ctx: ReturnType<typeof loadAclContext>,
  roots: readonly string[],
  descendants: boolean,
): Set<string> {
  const out = new Set<string>(roots);
  if (!descendants) return out;
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of ctx.tree.values()) {
      if (d.parentId !== null && out.has(d.parentId) && !out.has(d.id)) {
        out.add(d.id);
        grew = true;
      }
    }
  }
  return out;
}
