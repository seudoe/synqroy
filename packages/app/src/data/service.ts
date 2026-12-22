/* eslint-disable @typescript-eslint/explicit-module-boundary-types -- internal service; every method is typed by the IPC contract */
/**
 * The data service: owns the database and implements every contract method. It runs inside a
 * `utilityProcess` (see `entry.ts`) but has no Electron dependency, so tests drive it directly.
 */
import { AssistantData } from './assistant.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  OpBuilder,
  computeFireTimes,
  createFixedClock,
  defaultAlertPolicy,
  instantFromEpochMs,
  instantToEpochMs,
  makeWindow,
  appendSortKey,
  counters,
  createUuidV7Generator,
  domainError,
  err,
  newAlertId,
  newDirectoryId,
  newItemId,
  newOpGroupId,
  newOpId,
  ok,
  pathOf,
  planDelete,
  planRestore,
  selectionClosure as coreSelectionClosure,
  treeOf,
  type Alert,
  type Directory,
  type DeviceId,
  type DirectoryId,
  type DomainError,
  type IanaZone,
  type IdGenerator,
  type Instant,
  type Item,
  type Operation,
  type OpContext,
  type Principal,
  type RecurrenceException,
  type Result,
  type UserId,
} from '@synqroy/core';
import { DEFAULT_LIMITS } from '@synqroy/host/config';
import { providerOf } from './provider.js';
import { SyncData } from './syncData.js';
import { ExtData } from '@synqroy/host/extData';
import type { IpcError, IpcResult } from '../ipc/define.js';
import type {
  AlertFireDto,
  ItemDetail,
  ProfileInfo,
  SavedView,
  VirtualFolder,
} from '../ipc/contract.js';
import { openDb, type Db } from '@synqroy/host/db';
import { redo, undo, canRedo, canUndo, type HistoryDeps } from './history.js';
import {
  CURRENT_SCHEMA_VERSION,
  migrate,
  pendingMigrations,
  schemaVersion,
} from '@synqroy/host/migrations';
import type { Seeder } from '@synqroy/host/fixtures';
import { applyOperations, type ChangeBatch, type PipelineDeps } from '@synqroy/host/pipeline';
import {
  exceptionsFor,
  selectionClosure,
  getItem,
  listDirectories,
  newFolderColor,
  queryWindow,
  search,
  specFor,
  trashed,
} from '@synqroy/host/queries';
import { buildDoc, parseDoc, toIcs } from './exchange.js';
import { parseItem } from '@synqroy/host/store';

export interface ServiceOptions {
  readonly dir: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly systemZone: string;
  readonly safeMode?: boolean;
  readonly now?: () => Instant;
  readonly ids?: IdGenerator;
  readonly onChange?: (b: ChangeBatch) => void;
}

const toIpcError = (e: DomainError): IpcError => ({
  code: e.code,
  message: e.message,
  details: e.details,
});

export class DataService {
  readonly db: Db;
  readonly profile: ProfileInfo;
  /** Extension-facing data API (prompt 05). */
  readonly ext: ExtData;
  /** The assistant's view of the data (prompt 09). */
  readonly assistant: AssistantData;
  /** Account sync (prompt 08). */
  readonly sync: SyncData;
  private readonly ids: IdGenerator;
  private readonly nowFn: () => Instant;
  private readonly actor: Principal;
  private readonly deviceId: DeviceId;
  private readonly userId: UserId;
  private readonly onChange: (b: ChangeBatch) => void;

  constructor(readonly opts: ServiceOptions) {
    mkdirSync(opts.dir, { recursive: true });
    mkdirSync(join(opts.dir, 'backups'), { recursive: true });
    this.db = openDb(join(opts.dir, 'synqroy.db'));
    this.nowFn = opts.now ?? (() => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') as Instant);
    this.ids =
      opts.ids ??
      createUuidV7Generator({
        nowMs: () => Date.now(),
        randomBytes: (n) => new Uint8Array(randomBytes(n)),
      });
    this.onChange = opts.onChange ?? (() => undefined);

    // Snapshot before migrating an existing database (prompt 04 §4.5).
    const pending = pendingMigrations(this.db);
    if (pending.length > 0 && schemaVersion(this.db) > 0) this.snapshot('pre-migration');
    migrate(this.db, this.nowFn);

    const meta = (key: string, make: () => string): string => {
      const v = this.db.get('SELECT value FROM meta WHERE key = ?', [key])?.value;
      if (typeof v === 'string') return v;
      const created = make();
      this.db.run('INSERT INTO meta(key, value) VALUES (?, ?)', [key, created]);
      return created;
    };
    this.userId = meta('user_id', () => String(this.ids.next())) as UserId;
    this.deviceId = meta('device_id', () => randomUUID()) as DeviceId;
    const profileId = meta('profile_id', () => randomUUID());
    this.actor = { type: 'user', id: this.userId };
    this.ext = new ExtData(this.deps, this.userId, this.deviceId, DEFAULT_LIMITS);
    this.assistant = new AssistantData({
      ...this.deps,
      userId: this.userId,
      deviceId: this.deviceId,
    });
    this.sync = new SyncData({
      ...this.deps,
      actor: this.actor,
      deviceId: this.deviceId,
      backup: () => {
        this.snapshot('pre-import');
      },
    });
    this.profile = {
      profileId,
      userId: this.userId,
      deviceId: this.deviceId,
      systemZone: opts.systemZone,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      appVersion: opts.appVersion,
      platform: opts.platform,
      safeMode: opts.safeMode === true,
      recovery: false,
    };
  }

  close(): void {
    this.db.close();
  }

  // ---- plumbing -------------------------------------------------------------------------------

  /** For loading test data into a development profile. */
  get seeder(): Seeder {
    return { deps: this.deps, userId: this.userId, deviceId: this.deviceId };
  }

  private get deps(): PipelineDeps {
    return { db: this.db, ids: this.ids, now: this.nowFn, publish: this.onChange };
  }
  private get historyDeps(): HistoryDeps {
    return { ...this.deps, actor: this.actor, deviceId: this.deviceId };
  }
  private ctx(): OpContext {
    return {
      actor: this.actor,
      deviceId: this.deviceId,
      groupId: newOpGroupId(this.ids),
      now: this.nowFn(),
      newOpId: () => newOpId(this.ids),
    };
  }
  private apply(ops: Operation[], origin: 'ui' | 'import' | 'capture' = 'ui') {
    return applyOperations(this.deps, this.actor, ops, {
      origin,
      inTx: (d) => {
        d.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('redo_stack', '[]')");
      },
    });
  }
  private fail<T>(e: DomainError): IpcResult<T> {
    return err(toIpcError(e));
  }

  snapshot(label: string): string {
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.db`;
    this.db.snapshotTo(join(this.opts.dir, 'backups', name));
    return name;
  }

  // ---- profile ----------------------------------------------------------------------------------

  profileGet(): IpcResult<ProfileInfo> {
    return ok(this.profile);
  }

  // ---- directories ------------------------------------------------------------------------------

  directoriesList(p: { includeDeleted?: boolean | undefined }): IpcResult<Directory[]> {
    return ok(listDirectories(this.db, p.includeDeleted === true));
  }

  directoriesCreate(p: {
    parentId: string | null;
    name: string;
    color?: string | undefined;
    icon?: string | undefined;
  }): IpcResult<Directory> {
    const tree = treeOf(listDirectories(this.db, true));
    const now = this.nowFn();
    const dir = {
      id: newDirectoryId(this.ids),
      parentId: p.parentId as DirectoryId | null,
      name: p.name.trim(),
      kind: 'normal' as const,
      sortKey: appendSortKey(tree, p.parentId as DirectoryId | null),
      hidden: false,
      ownerScope: { type: 'user' as const, id: this.userId },
      revision: 0,
      createdAt: now,
      updatedAt: now,
      // No colour asked for: one that looks as different as it can from what is already there.
      color: p.color ?? newFolderColor(this.db),
      ...(p.icon === undefined ? {} : { icon: p.icon }),
    } satisfies Directory;
    const r = this.apply([new OpBuilder(this.ctx()).createDirectory(dir)]);
    return r.ok ? ok(this.requireDirectory(dir.id)) : this.fail(r.error);
  }

  directoriesRename(p: { id: string; name: string }): IpcResult<Directory> {
    const d = this.directory(p.id);
    if (d === undefined)
      return this.fail(domainError('NOT_FOUND', 'The directory does not exist.'));
    const r = this.apply([new OpBuilder(this.ctx()).renameDirectory(d, p.name.trim())]);
    return r.ok ? ok(this.requireDirectory(p.id)) : this.fail(r.error);
  }

  directoriesMove(p: { id: string; parentId: string | null }): IpcResult<Directory> {
    const d = this.directory(p.id);
    if (d === undefined)
      return this.fail(domainError('NOT_FOUND', 'The directory does not exist.'));
    const tree = treeOf(listDirectories(this.db, true));
    const key = appendSortKey(tree, p.parentId as DirectoryId | null);
    const r = this.apply([
      new OpBuilder(this.ctx()).moveDirectory(d, p.parentId as DirectoryId | null, key),
    ]);
    return r.ok ? ok(this.requireDirectory(p.id)) : this.fail(r.error);
  }

  directoriesPatch(p: {
    id: string;
    hidden?: boolean | undefined;
    color?: string | null | undefined;
    shades?: Directory['shades'] | null;
    icon?: string | null | undefined;
  }): IpcResult<Directory> {
    const d = this.directory(p.id);
    if (d === undefined)
      return this.fail(domainError('NOT_FOUND', 'The directory does not exist.'));
    const { color: _c, icon: _i, shades: _s, ...rest } = d;
    const shades = p.shades === undefined ? d.shades : (p.shades ?? undefined);
    const next: Directory = {
      ...rest,
      hidden: p.hidden ?? d.hidden,
      ...(shades === undefined ? {} : { shades }),
      ...(p.color === undefined
        ? d.color === undefined
          ? {}
          : { color: d.color }
        : p.color === null
          ? {}
          : { color: p.color }),
      ...(p.icon === undefined
        ? d.icon === undefined
          ? {}
          : { icon: d.icon }
        : p.icon === null
          ? {}
          : { icon: p.icon }),
    };
    const op = new OpBuilder(this.ctx()).patchDirectory(d, next);
    if (op === undefined) return ok(d);
    const r = this.apply([op]);
    return r.ok ? ok(this.requireDirectory(p.id)) : this.fail(r.error);
  }

  directoriesDelete(p: { id: string }): IpcResult<{ items: number; directories: number }> {
    const d = this.directory(p.id);
    if (d === undefined)
      return this.fail(domainError('NOT_FOUND', 'The directory does not exist.'));
    const tree = treeOf(listDirectories(this.db, true));
    const items = this.itemsUnder(tree, p.id, false);
    const plan = planDelete(tree, items, p.id as DirectoryId);
    const r = this.apply([new OpBuilder(this.ctx()).deleteDirectory(d, plan)]);
    return r.ok
      ? ok({ items: plan.itemIds.length, directories: plan.directoryIds.length })
      : this.fail(r.error);
  }

  directoriesRestore(p: { id: string }): IpcResult<{ items: number; directories: number }> {
    const d = this.directory(p.id);
    if (d === undefined)
      return this.fail(domainError('NOT_FOUND', 'The directory does not exist.'));
    const tree = treeOf(listDirectories(this.db, true));
    const items = this.itemsUnder(tree, p.id, true);
    const plan = planRestore(tree, items, p.id as DirectoryId);
    if (!plan.ok) return this.fail(plan.error);
    const r = this.apply([new OpBuilder(this.ctx()).restoreDirectory(d, plan.value)]);
    return r.ok
      ? ok({ items: plan.value.itemIds.length, directories: plan.value.directoryIds.length })
      : this.fail(r.error);
  }

  private directory(id: string): Directory | undefined {
    return listDirectories(this.db, true).find((d) => d.id === id);
  }
  private requireDirectory(id: string): Directory {
    const d = this.directory(id);
    if (d === undefined) throw new Error(`Directory ${id} vanished after commit`);
    return d;
  }
  /** Items in a directory subtree (live ones, or deleted ones when `deleted`). */
  private itemsUnder(tree: ReturnType<typeof treeOf>, id: string, deleted: boolean): Item[] {
    const ids = [id, ...[...tree.keys()].filter((k) => this.isDescendant(tree, k, id))];
    const out: Item[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of this.db.all(
        `SELECT json FROM items WHERE directory_id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS ${deleted ? 'NOT ' : ''}NULL`,
        chunk,
      ))
        out.push(parseItem(r.json));
    }
    return out;
  }
  private isDescendant(
    tree: ReturnType<typeof treeOf>,
    id: DirectoryId,
    ancestor: string,
  ): boolean {
    const parentOf = (d: DirectoryId): DirectoryId | null => tree.get(d)?.parentId ?? null;
    for (
      let cur = parentOf(id), guard = 0;
      cur !== null && guard < 64;
      cur = parentOf(cur), guard++
    ) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  // ---- items ------------------------------------------------------------------------------------

  itemsWindow(p: {
    start: string;
    end: string;
    viewerZone: string;
    directoryIds: string[] | null;
    exactDirectories?: boolean | undefined;
    query?: string | undefined;
    weekStart?: number | undefined;
  }) {
    const r = queryWindow(
      this.db,
      {
        start: p.start as Instant,
        end: p.end as Instant,
        viewerZone: p.viewerZone as IanaZone,
        directoryIds: p.directoryIds,
        exactDirectories: p.exactDirectories,
        query: p.query,
        visibleOnly: true,
        ...(p.weekStart === undefined ? {} : { weekStart: p.weekStart }),
      },
      this.nowFn(),
    );
    return ok(r);
  }

  itemsGet(p: { id: string }): IpcResult<ItemDetail> {
    const item = getItem(this.db, p.id);
    if (item === undefined) return this.fail(domainError('NOT_FOUND', 'The item does not exist.'));
    const alerts = this.db
      .all('SELECT json FROM alerts WHERE item_id = ?', [p.id])
      .map((r) => JSON.parse(String(r.json)) as never);
    const exceptions = exceptionsFor(this.db, [p.id]).get(p.id) ?? [];
    const tree = treeOf(listDirectories(this.db, true));
    return ok({
      item,
      provider: providerOf(this.db, item),
      alerts,
      exceptions,
      directoryPath: item.directoryId === null ? null : pathOf(tree, item.directoryId),
    });
  }

  /** What the user accepted from a capture: one operation group, marked with where it came from. */
  captureCreate(
    entries: readonly { draft: object; directoryId: string | null }[],
  ): IpcResult<{ groupId: string }> {
    const builder = new OpBuilder(this.ctx());
    const ops = entries.map((e) =>
      builder.createItem(
        this.newItem({ ...e.draft, directoryId: e.directoryId }, { kind: 'capture' }),
      ),
    );
    const r = this.apply(ops, 'capture');
    return r.ok ? ok({ groupId: ops[0]?.groupId ?? '' }) : this.fail(r.error);
  }

  private newItem(draft: object, source: Item['source']): Item {
    const now = this.nowFn();
    // A new item of the person's own is never locked, whatever the draft was copied from.
    const { locked: _locked, ...fields } = draft as { locked?: unknown };
    return {
      tags: [],
      availability: 'busy',
      priority: 2,
      status: 'planned',
      directoryId: null,
      metadata: {},
      ...fields,
      id: newItemId(this.ids),
      ownerScope: { type: 'user', id: this.userId },
      createdBy: { type: 'user', id: this.userId },
      source,
      managedBy: null,
      syncMode: 'none',
      revision: 0,
      createdAt: now,
      updatedAt: now,
    } as unknown as Item;
  }
  itemsCreate(p: { draft: Record<string, unknown> }): IpcResult<Item> {
    const item = this.newItem(p.draft, { kind: 'personal' });
    const r = this.apply([new OpBuilder(this.ctx()).createItem(item)]);
    return r.ok ? ok(getItem(this.db, item.id) ?? item) : this.fail(r.error);
  }

  /** An item made for the person by something that is not an extension (their Google Calendar). */
  itemsCreateFrom(p: { draft: Record<string, unknown>; source: Item['source'] }): IpcResult<Item> {
    const item = this.newItem(p.draft, p.source);
    const r = this.apply([new OpBuilder(this.ctx()).createItem(item)]);
    return r.ok ? ok(getItem(this.db, item.id) ?? item) : this.fail(r.error);
  }

  itemsUpdate(p: {
    id: string;
    changes: Record<string, unknown>;
    removeFields?: string[] | undefined;
    expectedRevision?: number | undefined;
  }): IpcResult<Item> {
    const before = getItem(this.db, p.id);
    if (before === undefined)
      return this.fail(domainError('NOT_FOUND', 'The item does not exist.'));
    const merged: Record<string, unknown> = { ...before, ...p.changes };
    for (const f of p.removeFields ?? []) Reflect.deleteProperty(merged, f);
    const b = new OpBuilder(this.ctx());
    const base =
      p.expectedRevision === undefined ? before : { ...before, revision: p.expectedRevision };
    const op = b.patchItem(base, merged as unknown as Item);
    if (op === undefined) return ok(before);
    const r = this.apply([op]);
    return r.ok ? ok(getItem(this.db, p.id) ?? before) : this.fail(r.error);
  }

  private batchItems(
    ids: readonly string[],
    make: (b: OpBuilder, item: Item) => Operation | undefined,
  ): Result<number> {
    const b = new OpBuilder(this.ctx());
    const ops: Operation[] = [];
    for (const id of ids) {
      const it = getItem(this.db, id);
      if (it === undefined) return err(domainError('NOT_FOUND', 'An item does not exist.', { id }));
      const op = make(b, it);
      if (op !== undefined) ops.push(op);
    }
    if (ops.length === 0) return ok(0);
    const r = this.apply(ops);
    return r.ok ? ok(ops.length) : err(r.error);
  }

  itemsSetAlerts(p: { id: string; alerts: Alert[] }): IpcResult<{ alerts: number }> {
    const item = getItem(this.db, p.id);
    if (item === undefined) return this.fail(domainError('NOT_FOUND', 'The item does not exist.'));
    const existing = this.db
      .all('SELECT json FROM alerts WHERE item_id = ?', [p.id])
      .map((r) => JSON.parse(String(r.json)) as Alert);
    const known = new Map(existing.map((a) => [a.id as string, a]));
    const b = new OpBuilder(this.ctx());
    const ops: Operation[] = [];
    const keep = new Set<string>();
    for (const next of p.alerts) {
      const before = known.get(next.id) ?? null;
      const alert: Alert =
        before === null ? { ...next, id: newAlertId(this.ids), itemId: item.id } : next;
      if (before !== null) keep.add(alert.id);
      if (before === null || JSON.stringify(before) !== JSON.stringify(alert)) {
        ops.push(b.upsertAlert(before, alert));
      }
    }
    for (const a of existing)
      if (!keep.has(a.id) && a.source === 'user') ops.push(b.removeAlert(a));
    if (ops.length === 0) return ok({ alerts: p.alerts.length });
    const r = this.apply(ops);
    return r.ok ? ok({ alerts: p.alerts.length }) : this.fail(r.error);
  }

  private exceptionOf(seriesId: string, recurrenceId: string): RecurrenceException | null {
    return (
      (exceptionsFor(this.db, [seriesId]).get(seriesId) ?? []).find(
        (e) => e.recurrenceId === recurrenceId,
      ) ?? null
    );
  }

  itemsEditOccurrence(p: {
    seriesId: string;
    recurrenceId: string;
    changes: Record<string, unknown>;
  }): IpcResult<{ ok: true }> {
    const series = getItem(this.db, p.seriesId);
    if (series?.recurrence === undefined) {
      return this.fail(domainError('NOT_FOUND', 'The recurring item does not exist.'));
    }
    const before = this.exceptionOf(p.seriesId, p.recurrenceId);
    const b = new OpBuilder(this.ctx());
    const op =
      Object.keys(p.changes).length === 0
        ? before === null
          ? undefined
          : b.removeException(before)
        : b.upsertException(before, {
            seriesId: series.id,
            recurrenceId: p.recurrenceId,
            kind: 'override',
            override: { ...before?.override, ...p.changes },
            revision: before === null ? 0 : before.revision + 1,
          } as unknown as RecurrenceException);
    if (op === undefined) return ok({ ok: true });
    const r = this.apply([op]);
    return r.ok ? ok({ ok: true }) : this.fail(r.error);
  }

  itemsCancelOccurrence(p: {
    seriesId: string;
    recurrenceId: string;
    cancelled: boolean;
  }): IpcResult<{ ok: true }> {
    const series = getItem(this.db, p.seriesId);
    if (series?.recurrence === undefined) {
      return this.fail(domainError('NOT_FOUND', 'The recurring item does not exist.'));
    }
    const before = this.exceptionOf(p.seriesId, p.recurrenceId);
    const b = new OpBuilder(this.ctx());
    let op: Operation | undefined;
    if (p.cancelled) {
      op = b.upsertException(before, {
        seriesId: series.id,
        recurrenceId: p.recurrenceId,
        kind: 'cancelled',
        revision: before === null ? 0 : before.revision + 1,
      } as unknown as RecurrenceException);
    } else if (before !== null) {
      op = b.removeException(before);
    }
    if (op === undefined) return ok({ ok: true });
    const r = this.apply([op]);
    return r.ok ? ok({ ok: true }) : this.fail(r.error);
  }

  itemsCopy(p: { ids: string[] } | { extensionId: string }): IpcResult<{ ids: string[] }> {
    const ids =
      'ids' in p
        ? p.ids
        : this.db
            .all('SELECT id FROM items WHERE deleted_at IS NULL AND source_extension_id = ?', [
              p.extensionId,
            ])
            .map((r) => String(r.id))
            .filter((id) => {
              const it = getItem(this.db, id);
              return it?.locked === true && it.hidden !== true;
            });
    const b = new OpBuilder(this.ctx());
    const ops: Operation[] = [];
    const made: string[] = [];
    for (const id of ids) {
      const it = getItem(this.db, id);
      if (it === undefined || it.deletedAt !== undefined) {
        return this.fail(domainError('NOT_FOUND', 'The item does not exist.'));
      }
      const {
        id: _id,
        ownerScope: _owner,
        createdBy: _by,
        source: _source,
        managedBy: _manager,
        syncMode: _mode,
        metadata: _metadata,
        revision: _revision,
        createdAt: _created,
        updatedAt: _updated,
        hidden: _hidden,
        copyOf: _copyOf,
        ...fields
      } = it;
      const copy = this.newItem(
        { ...fields, copyOf: { id: it.id, title: it.title } },
        { kind: 'personal' },
      );
      ops.push(b.createItem(copy));
      for (const e of exceptionsFor(this.db, [id]).get(it.id) ?? []) {
        ops.push(b.upsertException(null, { ...e, seriesId: copy.id, revision: 0 }));
      }
      for (const r of this.db.all('SELECT json FROM alerts WHERE item_id = ?', [id])) {
        const a = JSON.parse(String(r.json)) as Alert;
        if (a.source !== 'user') continue;
        ops.push(b.upsertAlert(null, { ...a, id: newAlertId(this.ids), itemId: copy.id }));
      }
      const hide = it.hidden === true ? undefined : b.patchItem(it, { ...it, hidden: true });
      if (hide !== undefined) ops.push(hide);
      made.push(copy.id);
    }
    if (ops.length === 0) return ok({ ids: [] });
    const r = this.apply(ops);
    return r.ok ? ok({ ids: made }) : this.fail(r.error);
  }

  itemsSetHidden(p: { ids: string[]; hidden: boolean }): IpcResult<{ changed: number }> {
    const r = this.batchItems(p.ids, (b, it) => {
      if ((it.hidden === true) === p.hidden) return undefined;
      const { hidden: _hidden, ...shown } = it;
      return b.patchItem(it, p.hidden ? { ...it, hidden: true } : shown);
    });
    return r.ok ? ok({ changed: r.value }) : this.fail(r.error);
  }

  itemsMove(p: { ids: string[]; directoryId: string | null }): IpcResult<{ moved: number }> {
    const r = this.batchItems(p.ids, (b, it) =>
      it.directoryId === p.directoryId
        ? undefined
        : b.moveItem(it, p.directoryId as DirectoryId | null),
    );
    return r.ok ? ok({ moved: r.value }) : this.fail(r.error);
  }
  itemsDelete(p: { ids: string[] }): IpcResult<{ deleted: number }> {
    const r = this.batchItems(p.ids, (b, it) =>
      it.deletedAt === undefined ? b.deleteItem(it) : undefined,
    );
    return r.ok ? ok({ deleted: r.value }) : this.fail(r.error);
  }
  itemsRestore(p: { ids: string[] }): IpcResult<{ restored: number }> {
    const r = this.batchItems(p.ids, (b, it) =>
      it.deletedAt === undefined ? undefined : b.restoreItem(it),
    );
    return r.ok ? ok({ restored: r.value }) : this.fail(r.error);
  }

  itemsCounters(p: {
    directoryIds: string[] | null;
    exactDirectories?: boolean | undefined;
    zone: string;
  }) {
    const tree = treeOf(listDirectories(this.db));
    const sel =
      p.directoryIds === null
        ? ('all' as const)
        : p.exactDirectories === true
          ? {
              dirs: new Set(p.directoryIds as DirectoryId[]),
              includeRoot: p.directoryIds.length > 0,
            }
          : coreSelectionClosure(tree, p.directoryIds as DirectoryId[]);
    const rows = this.db.all(
      "SELECT json FROM items WHERE deleted_at IS NULL AND status IN ('planned','in_progress','awaiting_update') OR (deleted_at IS NULL AND start_ms >= ? AND start_ms < ?)",
      [Date.now() - 86_400_000 * 2, Date.now() + 86_400_000 * 2],
    );
    const items = rows.map((r) => parseItem(r.json)).filter((i) => i.hidden !== true);
    return ok(counters(items, sel, this.nowFn(), p.zone as IanaZone));
  }

  itemsRows() {
    const rows = this.db.all(
      `SELECT id, title, directory_id, semantic_type, status, priority, start_ms, start_date, start_zone, end_ms, end_date, recurring,
              source_extension_id, json_extract(json, '$.hidden') AS hidden
       FROM items WHERE deleted_at IS NULL ORDER BY COALESCE(start_ms, 0), title`,
    );
    return ok(
      rows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        directoryId: typeof r.directory_id === 'string' ? r.directory_id : null,
        semanticType: String(r.semantic_type),
        status: String(r.status),
        priority: Number(r.priority),
        startMs: r.start_ms === null ? null : Number(r.start_ms),
        startDate: typeof r.start_date === 'string' ? r.start_date : null,
        zone: typeof r.start_zone === 'string' ? r.start_zone : null,
        endMs: r.end_ms === null ? null : Number(r.end_ms),
        endDate: typeof r.end_date === 'string' ? r.end_date : null,
        recurring: r.recurring === 1,
        hidden: Number(r.hidden) === 1,
        extensionId: typeof r.source_extension_id === 'string' ? r.source_extension_id : null,
      })),
    );
  }

  itemsRecent(p: { limit: number }) {
    return ok(
      this.db
        .all('SELECT json FROM items WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?', [
          p.limit,
        ])
        .map((r) => parseItem(r.json)),
    );
  }

  // ---- history ----------------------------------------------------------------------------------

  opsUndo(p: { force?: boolean | undefined }): IpcResult<{ summary: string }> {
    const r = undo(this.historyDeps, { force: p.force === true });
    return r.ok
      ? ok({ summary: r.value.summary })
      : err({ ...toIpcError(r.error), details: r.error.conflicts ?? r.error.details });
  }
  /** Undoes one particular group (an applied assistant card), if it has not been undone. */
  opsUndoGroup(groupId: string): IpcResult<{ summary: string }> {
    const done = this.db.get('SELECT 1 AS x FROM oplog WHERE group_id = ? AND state = ?', [
      groupId,
      'done',
    ]);
    if (done === undefined) return this.fail(domainError('NOT_FOUND', 'That was already undone.'));
    const r = undo(this.historyDeps, { groupId });
    return r.ok
      ? ok({ summary: r.value.summary })
      : err({ ...toIpcError(r.error), details: r.error.conflicts ?? r.error.details });
  }
  opsRedo(p: { force?: boolean | undefined }): IpcResult<{ summary: string }> {
    const r = redo(this.historyDeps, { force: p.force === true });
    return r.ok
      ? ok({ summary: r.value.summary })
      : err({ ...toIpcError(r.error), details: r.error.conflicts ?? r.error.details });
  }
  opsStatus() {
    return ok({ canUndo: canUndo(this.db, Date.parse(this.nowFn())), canRedo: canRedo(this.db) });
  }

  // ---- search -----------------------------------------------------------------------------------

  searchQuery(p: { text: string; limit: number; zone: string }) {
    const tree = treeOf(listDirectories(this.db, true));
    const hits = search(this.db, p.text, {
      zone: p.zone as IanaZone,
      now: this.nowFn(),
      limit: p.limit,
    });
    return ok(
      hits.map((h) => ({
        item: h.item,
        ...(h.snippet === undefined ? {} : { snippet: h.snippet }),
        directoryPath: h.item.directoryId === null ? null : pathOf(tree, h.item.directoryId),
      })),
    );
  }
  searchFilterSpec(p: { text: string; zone: string }) {
    return ok(specFor(p.text, p.zone as IanaZone, this.nowFn(), listDirectories(this.db), 1));
  }

  // ---- settings, views, folders -------------------------------------------------------------------

  settingsGetAll() {
    const out: Record<string, unknown> = {};
    for (const r of this.db.all('SELECT key, json FROM settings'))
      out[String(r.key)] = JSON.parse(String(r.json));
    return ok(out);
  }
  settingsSet(p: { key: string; value: unknown }) {
    this.db.run('INSERT OR REPLACE INTO settings(key, json) VALUES (?, ?)', [
      p.key,
      JSON.stringify(p.value ?? null),
    ]);
    return ok({});
  }
  viewsList() {
    return ok(
      this.db
        .all('SELECT json FROM saved_views ORDER BY name')
        .map((r) => JSON.parse(String(r.json)) as SavedView),
    );
  }
  viewsSave(p: SavedView) {
    this.db.run('INSERT OR REPLACE INTO saved_views(id, name, json) VALUES (?,?,?)', [
      p.id,
      p.name,
      JSON.stringify(p),
    ]);
    return ok({});
  }
  viewsRemove(p: { id: string }) {
    this.db.run('DELETE FROM saved_views WHERE id = ?', [p.id]);
    return ok({});
  }
  foldersList() {
    return ok(
      this.db
        .all('SELECT json FROM virtual_folders ORDER BY name')
        .map((r) => JSON.parse(String(r.json)) as VirtualFolder),
    );
  }
  foldersSave(p: VirtualFolder) {
    this.db.run('INSERT OR REPLACE INTO virtual_folders(id, name, json) VALUES (?,?,?)', [
      p.id,
      p.name,
      JSON.stringify(p),
    ]);
    return ok({});
  }
  foldersRemove(p: { id: string }) {
    this.db.run('DELETE FROM virtual_folders WHERE id = ?', [p.id]);
    return ok({});
  }

  // ---- alerts -------------------------------------------------------------------------------------

  /**
   * Alerts that fire from `now - lookbackMinutes` to `now + horizonHours`, minus the ones already
   * recorded in `fired_alerts`. `missed` marks those whose time has already passed.
   */
  alertsUpcoming(p: {
    horizonHours: number;
    lookbackMinutes: number;
    zone: string;
  }): IpcResult<AlertFireDto[]> {
    const nowMs = instantToEpochMs(this.nowFn());
    const fromMs = nowMs - p.lookbackMinutes * 60_000;
    const toMs = nowMs + p.horizonHours * 3_600_000;
    const w = makeWindow(instantFromEpochMs(fromMs), instantFromEpochMs(toMs));
    if (!w.ok) return this.fail(w.error);
    const pad = 3 * 86_400_000;
    const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
    const items = this.db
      .all(
        `SELECT json FROM items WHERE deleted_at IS NULL AND status NOT IN ('completed','cancelled')
           AND (recurring = 1 OR start_ms BETWEEN ? AND ? OR start_date BETWEEN ? AND ?)`,
        [fromMs - pad, toMs + pad, day(fromMs - pad), day(toMs + pad)],
      )
      .map((r) => parseItem(r.json))
      .filter((i) => i.hidden !== true);
    const ids = items.map((i) => i.id as string);
    const alerts: Alert[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of this.db.all(
        `SELECT json FROM alerts WHERE item_id IN (${chunk.map(() => '?').join(',')})`,
        chunk,
      ))
        alerts.push(JSON.parse(String(r.json)) as Alert);
    }
    const exc = exceptionsFor(
      this.db,
      items.filter((i) => i.recurrence !== undefined).map((i) => i.id as string),
    );
    const fires = computeFireTimes({
      items,
      exceptions: [...exc.values()].flat(),
      alerts,
      policy: defaultAlertPolicy,
      window: w.value,
      clock: createFixedClock(instantFromEpochMs(fromMs), p.zone as IanaZone),
    });
    if (!fires.ok) return this.fail(domainError('VALIDATION_FAILED', 'Could not compute alerts.'));
    const byId = new Map(items.map((i) => [i.id as string, i]));
    const out: {
      fireAt: string;
      itemId: string;
      title: string;
      dedupeKey: string;
      persistent: boolean;
      source: string;
      missed: boolean;
    }[] = [];
    for (const f of fires.value) {
      if (!f.channels.includes('desktop')) continue;
      if (this.db.get('SELECT 1 AS x FROM fired_alerts WHERE dedupe_key = ?', [f.dedupeKey]))
        continue;
      out.push({
        fireAt: f.fireAt,
        itemId: f.itemId,
        title: byId.get(f.itemId)?.title ?? '',
        dedupeKey: f.dedupeKey,
        persistent: f.persistent,
        source: f.source,
        missed: instantToEpochMs(f.fireAt) < nowMs,
      });
    }
    out.sort((a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt));
    return ok(out);
  }

  /** Records delivered alerts; returns the keys that were new (the caller shows only those). */
  alertsMarkFired(p: {
    entries: {
      dedupeKey: string;
      itemId: string;
      title: string;
      fireAt: string;
      missed: boolean;
    }[];
  }) {
    const fresh: string[] = [];
    const at = this.nowFn();
    for (const e of p.entries) {
      if (this.db.get('SELECT 1 AS x FROM fired_alerts WHERE dedupe_key = ?', [e.dedupeKey]))
        continue;
      this.db.run(
        'INSERT INTO fired_alerts(dedupe_key, fired_at, device_id, item_id, title, fire_at, missed) VALUES (?,?,?,?,?,?,?)',
        [e.dedupeKey, at, this.deviceId, e.itemId, e.title, e.fireAt, e.missed ? 1 : 0],
      );
      fresh.push(e.dedupeKey);
    }
    return ok({ fresh });
  }

  /** Delivered and missed alerts of the last `days` days, newest first. */
  alertsHistory(p: { days: number }) {
    const since = instantFromEpochMs(instantToEpochMs(this.nowFn()) - p.days * 86_400_000);
    return ok(
      this.db
        .all(
          `SELECT dedupe_key, item_id, title, fire_at, missed FROM fired_alerts
           WHERE fired_at >= ? ORDER BY fired_at DESC LIMIT 200`,
          [since],
        )
        .map((r) => ({
          dedupeKey: String(r.dedupe_key),
          itemId: typeof r.item_id === 'string' ? r.item_id : null,
          title: typeof r.title === 'string' ? r.title : '',
          fireAt: typeof r.fire_at === 'string' ? r.fire_at : '',
          missed: Number(r.missed) === 1,
        })),
    );
  }

  /** Adds a one-off absolute alert `minutes` from now (the notification's Snooze action). */
  alertsSnooze(p: { itemId: string; minutes: number }) {
    const existing = this.db
      .all('SELECT json FROM alerts WHERE item_id = ?', [p.itemId])
      .map((r) => JSON.parse(String(r.json)) as Alert);
    const at = instantFromEpochMs(instantToEpochMs(this.nowFn()) + p.minutes * 60_000);
    const snooze: Alert = {
      id: newAlertId(this.ids),
      itemId: p.itemId as Alert['itemId'],
      trigger: { type: 'absolute', at },
      source: 'user',
      channels: ['desktop'],
      persistent: false,
      enabled: true,
    };
    const r = this.itemsSetAlerts({ id: p.itemId, alerts: [...existing, snooze] });
    return r.ok ? ok({ at }) : r;
  }

  // ---- import / export ----------------------------------------------------------------------------

  private exportScope(directoryIds: readonly string[] | null): {
    dirs: Directory[];
    items: Item[];
  } {
    const all = listDirectories(this.db);
    const closure = directoryIds === null ? null : selectionClosure(all, directoryIds);
    const dirs = closure === null ? all : all.filter((d) => closure.has(d.id));
    const items = this.db
      .all('SELECT json FROM items WHERE deleted_at IS NULL ORDER BY seq')
      .map((r) => parseItem(r.json))
      .filter((i) => closure === null || (i.directoryId !== null && closure.has(i.directoryId)));
    return { dirs, items };
  }

  /** Serialises the chosen directories (or everything) as a Synqroy JSON document or an .ics file. */
  exchangeExport(p: { format: 'json' | 'ics'; directoryIds: string[] | null }) {
    const { dirs, items } = this.exportScope(p.directoryIds);
    const now = this.nowFn();
    const stamp = now.slice(0, 10);
    if (p.format === 'ics')
      return ok({
        filename: `synqroy-${stamp}.ics`,
        content: toIcs(items, now),
        count: items.length,
      });
    return ok({
      filename: `synqroy-${stamp}.json`,
      content: JSON.stringify(buildDoc(dirs, items, now), null, 2),
      count: items.length,
    });
  }

  /**
   * Imports a Synqroy JSON document. Everything gets fresh ids (so importing twice duplicates,
   * visibly, rather than overwriting); a snapshot is taken first (prompt 04 §8.3).
   */
  exchangeImport(p: {
    content: string;
  }): IpcResult<{ directories: number; items: number; skipped: number }> {
    const doc = parseDoc(p.content);
    if ('error' in doc) return this.fail(domainError('VALIDATION_FAILED', doc.error));
    this.backupsCreate();
    const extras = (d: Directory): { color?: string; icon?: string } => ({
      ...(d.color === undefined ? {} : { color: d.color }),
      ...(d.icon === undefined ? {} : { icon: d.icon }),
    });
    const dirMap = new Map<string, string>();
    let directories = 0;
    let items = 0;
    let skipped = 0;
    const pending = [...doc.directories];
    // Parents first; a directory whose parent never appears is attached to the root.
    for (let guard = pending.length + 1; pending.length > 0 && guard > 0; guard--) {
      for (const d of [...pending]) {
        const parent = d.parentId === null ? null : (dirMap.get(d.parentId) ?? undefined);
        if (parent === undefined && pending.some((o) => o.id === d.parentId)) continue;
        let r = this.directoriesCreate({ parentId: parent ?? null, name: d.name, ...extras(d) });
        if (r.ok && d.shades !== undefined) {
          r = this.directoriesPatch({ id: r.value.id, shades: d.shades });
        }
        // A sibling with the same name already exists: keep both, visibly.
        for (let n = 1; !r.ok && n <= 20; n++)
          r = this.directoriesCreate({
            parentId: parent ?? null,
            name: `${d.name} (imported${n > 1 ? ` ${String(n)}` : ''})`,
            ...extras(d),
          });
        pending.splice(pending.indexOf(d), 1);
        if (r.ok) {
          dirMap.set(d.id, r.value.id);
          directories++;
        } else skipped++;
      }
    }
    for (const it of doc.items) {
      const {
        id: _id,
        revision: _r,
        createdAt: _c,
        updatedAt: _u,
        ...rest
      } = it as unknown as Record<string, unknown>;
      const dir =
        typeof rest.directoryId === 'string' ? (dirMap.get(rest.directoryId) ?? null) : null;
      const r = this.itemsCreate({ draft: { ...rest, directoryId: dir } });
      if (r.ok) items++;
      else skipped++;
    }
    return ok({ directories, items, skipped });
  }

  // ---- trash, backups -----------------------------------------------------------------------------

  trashList() {
    return ok(trashed(this.db));
  }

  /** Permanently removes trash older than `olderThanDays` (default: everything in the trash). */
  trashPurge(p: { olderThanDays?: number | undefined }) {
    const cutoff = new Date(
      Date.parse(this.nowFn()) - (p.olderThanDays ?? 0) * 86_400_000,
    ).toISOString();
    return ok({
      purged: this.db.immediate(() => {
        const ids = this.db
          .all('SELECT id FROM items WHERE deleted_at IS NOT NULL AND deleted_at <= ?', [cutoff])
          .map((r) => String(r.id));
        for (const id of ids) {
          this.db.run('DELETE FROM recurrence_exceptions WHERE series_id = ?', [id]);
          this.db.run('DELETE FROM alerts WHERE item_id = ?', [id]);
          this.db.run('DELETE FROM tracker_links WHERE item_id = ? OR tracker_id = ?', [id, id]);
          this.db.run('DELETE FROM overlays WHERE item_id = ?', [id]);
          this.db.run('DELETE FROM items WHERE id = ?', [id]);
        }
        this.db.run(
          `DELETE FROM directories WHERE deleted_at IS NOT NULL AND deleted_at <= ?
             AND id NOT IN (SELECT directory_id FROM items WHERE directory_id IS NOT NULL)
             AND id NOT IN (SELECT parent_id FROM directories WHERE parent_id IS NOT NULL)`,
          [cutoff],
        );
        return ids.length;
      }),
    });
  }

  backupsList() {
    const dir = join(this.opts.dir, 'backups');
    return ok(
      readdirSync(dir)
        .filter((f) => f.endsWith('.db'))
        .map((name) => {
          const s = statSync(join(dir, name));
          return { name, bytes: s.size, at: s.mtime.toISOString() };
        })
        .sort((a, b) => b.at.localeCompare(a.at)),
    );
  }
  backupsCreate() {
    return ok({ name: this.snapshot('manual') });
  }

  /** Keeps 7 daily and 4 weekly snapshots (prompt 04 §8.3). Returns the number removed. */
  pruneBackups(nowMs = Date.now()): number {
    const dir = join(this.opts.dir, 'backups');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.db'))
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }));
    files.sort((a, b) => b.at - a.at);
    const keep = new Set<string>();
    const days = new Set<string>();
    const weeks = new Set<string>();
    for (const f of files) {
      if (f.name.includes('pre-migration') || f.name.includes('pre-import')) {
        if (nowMs - f.at < 30 * 86_400_000) keep.add(f.name);
        continue;
      }
      const day = new Date(f.at).toISOString().slice(0, 10);
      const week = String(Math.floor(f.at / (7 * 86_400_000)));
      if (days.size < 7 && !days.has(day)) {
        days.add(day);
        keep.add(f.name);
      } else if (weeks.size < 4 && !weeks.has(week)) {
        weeks.add(week);
        keep.add(f.name);
      }
    }
    let removed = 0;
    for (const f of files)
      if (!keep.has(f.name)) {
        rmSync(join(dir, f.name), { force: true });
        removed++;
      }
    return removed;
  }
}

/* eslint-enable @typescript-eslint/explicit-module-boundary-types -- end of the contract-typed service */
