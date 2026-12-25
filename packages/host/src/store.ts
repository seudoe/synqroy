/**
 * Entity persistence: JSON documents validated with the core schemas on read, plus the indexed
 * columns that queries filter on. The operation pipeline loads the entities an operation touches
 * into a core `OpsState`, runs core's `reduceAll`, and writes back what changed, so the SQL
 * write path and the reference reducer share one definition of every operation.
 */
import {
  AlertSchema,
  DirectorySchema,
  GrantSchema,
  ItemSchema,
  OverlaySchema,
  RecurrenceExceptionSchema,
  TrackerLinkSchema,
  emptyState,
  exceptionKey,
  overlayKey,
  trackerLinkKey,
  type Alert,
  type Directory,
  type Grant,
  type Item,
  type Operation,
  type Overlay,
  type OpsState,
  type RecurrenceException,
  type TrackerLink,
} from '@synqroy/core';
import type { z } from 'zod';
import type { Db, Row, SqlValue } from './db.js';

function parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const r = schema.safeParse(JSON.parse(String(json)));
  if (!r.success) throw new Error(`Stored ${what} failed validation: ${r.error.message}`);
  return r.data;
}

export const parseItem = (json: unknown): Item =>
  parse(ItemSchema as z.ZodType<Item>, json, 'item');
export const parseDirectory = (json: unknown): Directory =>
  parse(DirectorySchema as z.ZodType<Directory>, json, 'directory');

const MS_RE = /UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?/;

/** When a series ends (epoch ms), or null when it is unbounded or unknown (the safe default). */
export function seriesUntilMs(item: Item): number | null {
  const rec = item.recurrence;
  if (rec === undefined) return null;
  if (rec.kind === 'interval') return rec.until === undefined ? null : Date.parse(rec.until);
  const m = MS_RE.exec(rec.rrule);
  if (m === null) return null;
  const [, y, mo, d, h, mi, s] = m;
  return Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h ?? 23),
    Number(mi ?? 59),
    Number(s ?? 59),
  );
}

function itemColumns(item: Item): Record<string, SqlValue> {
  const t = item.temporal;
  const base: Record<string, SqlValue> = {
    start_ms: null,
    end_ms: null,
    start_zone: null,
    end_zone: null,
    start_date: null,
    end_date: null,
  };
  if (t.shape === 'moment') {
    const ms = Date.parse(t.at);
    Object.assign(base, { start_ms: ms, end_ms: ms, start_zone: t.zone, end_zone: t.zone });
  } else if (t.shape === 'interval') {
    Object.assign(base, {
      start_ms: Date.parse(t.start),
      end_ms: Date.parse(t.end),
      start_zone: t.startZone,
      end_zone: t.endZone,
    });
  } else {
    Object.assign(base, { start_date: t.startDate, end_date: t.endDate });
  }
  return base;
}

export function putItem(db: Db, item: Item): void {
  const c = itemColumns(item);
  const params: SqlValue[] = [
    item.id,
    item.directoryId,
    item.title,
    item.description ?? '',
    item.location ?? '',
    item.tags.join(' '),
    item.semanticType,
    item.status,
    item.priority,
    item.temporal.shape,
    c.start_ms ?? null,
    c.end_ms ?? null,
    c.start_zone ?? null,
    c.end_zone ?? null,
    c.start_date ?? null,
    c.end_date ?? null,
    item.recurrence === undefined ? 0 : 1,
    seriesUntilMs(item),
    item.managedBy,
    item.source.kind === 'extension' ? (item.source.extensionId ?? null) : null,
    item.source.kind === 'extension' ? (item.source.externalId ?? null) : null,
    item.deletedAt ?? null,
    item.updatedAt,
    item.revision,
    JSON.stringify(item),
  ];
  db.run(
    `INSERT INTO items (id, directory_id, title, description, location, tags, semantic_type, status, priority,
       shape, start_ms, end_ms, start_zone, end_zone, start_date, end_date, recurring, series_until_ms,
       managed_by, source_extension_id, source_external_id, deleted_at, updated_at, revision, json)
     VALUES (${params.map(() => '?').join(',')})
     ON CONFLICT(id) DO UPDATE SET
       directory_id=excluded.directory_id, title=excluded.title, description=excluded.description,
       location=excluded.location, tags=excluded.tags, semantic_type=excluded.semantic_type,
       status=excluded.status, priority=excluded.priority, shape=excluded.shape,
       start_ms=excluded.start_ms, end_ms=excluded.end_ms, start_zone=excluded.start_zone,
       end_zone=excluded.end_zone, start_date=excluded.start_date, end_date=excluded.end_date,
       recurring=excluded.recurring, series_until_ms=excluded.series_until_ms,
       managed_by=excluded.managed_by, source_extension_id=excluded.source_extension_id,
       source_external_id=excluded.source_external_id, deleted_at=excluded.deleted_at,
       updated_at=excluded.updated_at, revision=excluded.revision, json=excluded.json`,
    params,
  );
}

export function putDirectory(db: Db, d: Directory): void {
  db.run(
    `INSERT INTO directories (id, parent_id, name, kind, sort_key, hidden, deleted_at, updated_at, revision, json)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, name=excluded.name, kind=excluded.kind,
       sort_key=excluded.sort_key, hidden=excluded.hidden, deleted_at=excluded.deleted_at,
       updated_at=excluded.updated_at, revision=excluded.revision, json=excluded.json`,
    [
      d.id,
      d.parentId,
      d.name,
      d.kind,
      d.sortKey,
      d.hidden ? 1 : 0,
      d.deletedAt ?? null,
      d.updatedAt,
      d.revision,
      JSON.stringify(d),
    ],
  );
}

const jsonOf = (r: Row | undefined): unknown => r?.json;

function getItem(db: Db, id: string): Item | undefined {
  const r = db.get('SELECT json FROM items WHERE id = ?', [id]);
  return r === undefined ? undefined : parseItem(jsonOf(r));
}
function getDirectory(db: Db, id: string): Directory | undefined {
  const r = db.get('SELECT json FROM directories WHERE id = ?', [id]);
  return r === undefined ? undefined : parseDirectory(jsonOf(r));
}

/** The ids of every entity an operation can read or write. */
export interface Touched {
  items: Set<string>;
  directories: Set<string>;
  exceptions: Set<string>;
  alerts: Set<string>;
  grants: Set<string>;
  trackerLinks: Set<string>;
  overlays: Set<string>;
}
export const newTouched = (): Touched => ({
  items: new Set(),
  directories: new Set(),
  exceptions: new Set(),
  alerts: new Set(),
  grants: new Set(),
  trackerLinks: new Set(),
  overlays: new Set(),
});

export function touch(t: Touched, op: Operation): void {
  const id = op.entity.id;
  switch (op.entity.type) {
    case 'item':
      t.items.add(id);
      break;
    case 'directory':
      t.directories.add(id);
      break;
    case 'exception':
      t.exceptions.add(id);
      break;
    case 'alert':
      t.alerts.add(id);
      break;
    case 'grant':
      t.grants.add(id);
      break;
    case 'trackerLink':
      t.trackerLinks.add(id);
      break;
    case 'overlay':
      t.overlays.add(id);
      break;
    case 'extData':
      // Kept in `extension_kv`, not in these tables: nothing to load for the reducer.
      break;
  }
  if (op.kind === 'directory.delete' || op.kind === 'directory.restore') {
    for (const d of op.payload.directoryIds) t.directories.add(d);
    for (const i of op.payload.itemIds) t.items.add(i);
  }
}

/** Loads the touched entities into an `OpsState` (what the reducer sees). */
export function loadState(db: Db, t: Touched): OpsState {
  const items = new Map<string, Item>();
  for (const id of t.items) {
    const v = getItem(db, id);
    if (v !== undefined) items.set(id, v);
  }
  const directories = new Map<string, Directory>();
  for (const id of t.directories) {
    const v = getDirectory(db, id);
    if (v !== undefined) directories.set(id, v);
  }
  const exceptions = new Map<string, RecurrenceException>();
  for (const key of t.exceptions) {
    const [series, rid] = key.split('|');
    const r = db.get(
      'SELECT json FROM recurrence_exceptions WHERE series_id = ? AND recurrence_id = ?',
      [series ?? '', rid ?? ''],
    );
    if (r !== undefined)
      exceptions.set(
        key,
        parse(RecurrenceExceptionSchema as z.ZodType<RecurrenceException>, r.json, 'exception'),
      );
  }
  const alerts = new Map<string, Alert>();
  for (const id of t.alerts) {
    const r = db.get('SELECT json FROM alerts WHERE id = ?', [id]);
    if (r !== undefined) alerts.set(id, parse(AlertSchema as z.ZodType<Alert>, r.json, 'alert'));
  }
  const grants = new Map<string, Grant>();
  for (const id of t.grants) {
    const r = db.get('SELECT json FROM grants WHERE id = ?', [id]);
    if (r !== undefined) grants.set(id, parse(GrantSchema as z.ZodType<Grant>, r.json, 'grant'));
  }
  const trackerLinks = new Map<string, TrackerLink>();
  for (const key of t.trackerLinks) {
    const [tr, it] = key.split('|');
    const r = db.get('SELECT json FROM tracker_links WHERE tracker_id = ? AND item_id = ?', [
      tr ?? '',
      it ?? '',
    ]);
    if (r !== undefined)
      trackerLinks.set(
        key,
        parse(TrackerLinkSchema as z.ZodType<TrackerLink>, r.json, 'tracker link'),
      );
  }
  const overlays = new Map<string, Overlay>();
  for (const key of t.overlays) {
    const [u, it] = key.split('|');
    const r = db.get('SELECT json FROM overlays WHERE user_id = ? AND item_id = ?', [
      u ?? '',
      it ?? '',
    ]);
    if (r !== undefined)
      overlays.set(key, parse(OverlaySchema as z.ZodType<Overlay>, r.json, 'overlay'));
  }
  return {
    ...emptyState(),
    items,
    directories,
    exceptions,
    alerts,
    grants,
    trackerLinks,
    overlays,
  };
}

export interface Changed {
  readonly type:
    'item' | 'directory' | 'exception' | 'alert' | 'grant' | 'trackerLink' | 'overlay' | 'extData';
  readonly id: string;
  readonly kind: 'created' | 'updated' | 'deleted';
}

/** Writes back every touched entity whose value differs between `before` and `after`. */
export function saveDiff(db: Db, t: Touched, before: OpsState, after: OpsState): Changed[] {
  const out: Changed[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const kindOf = (b: unknown, a: unknown): Changed['kind'] | null =>
    b === undefined
      ? a === undefined
        ? null
        : 'created'
      : a === undefined
        ? 'deleted'
        : same(a, b)
          ? null
          : 'updated';

  // Folders first: an item in the same batch may live in a folder that batch creates.
  for (const id of t.directories) {
    const b = before.directories.get(id);
    const a = after.directories.get(id);
    const k = kindOf(b, a);
    if (k === null || a === undefined) continue;
    putDirectory(db, a);
    out.push({ type: 'directory', id, kind: k });
  }
  for (const id of t.items) {
    const b = before.items.get(id);
    const a = after.items.get(id);
    const k = kindOf(b, a);
    if (k === null || a === undefined) continue;
    putItem(db, a);
    out.push({ type: 'item', id, kind: k });
  }
  for (const key of t.exceptions) {
    const b = before.exceptions.get(key);
    const a = after.exceptions.get(key);
    const k = kindOf(b, a);
    if (k === null) continue;
    if (a === undefined)
      db.run(
        'DELETE FROM recurrence_exceptions WHERE series_id = ? AND recurrence_id = ?',
        key.split('|'),
      );
    else
      db.run(
        'INSERT OR REPLACE INTO recurrence_exceptions(series_id, recurrence_id, json) VALUES (?,?,?)',
        [a.seriesId, a.recurrenceId, JSON.stringify(a)],
      );
    out.push({ type: 'exception', id: a === undefined ? key : exceptionKey(a), kind: k });
  }
  for (const id of t.alerts) {
    const b = before.alerts.get(id);
    const a = after.alerts.get(id);
    const k = kindOf(b, a);
    if (k === null) continue;
    if (a === undefined) db.run('DELETE FROM alerts WHERE id = ?', [id]);
    else
      db.run('INSERT OR REPLACE INTO alerts(id, item_id, json) VALUES (?,?,?)', [
        a.id,
        a.itemId,
        JSON.stringify(a),
      ]);
    out.push({ type: 'alert', id, kind: k });
  }
  for (const id of t.grants) {
    const b = before.grants.get(id);
    const a = after.grants.get(id);
    const k = kindOf(b, a);
    if (k === null) continue;
    if (a === undefined) db.run('DELETE FROM grants WHERE id = ?', [id]);
    else db.run('INSERT OR REPLACE INTO grants(id, json) VALUES (?,?)', [a.id, JSON.stringify(a)]);
    out.push({ type: 'grant', id, kind: k });
  }
  for (const key of t.trackerLinks) {
    const b = before.trackerLinks.get(key);
    const a = after.trackerLinks.get(key);
    const k = kindOf(b, a);
    if (k === null) continue;
    if (a === undefined)
      db.run('DELETE FROM tracker_links WHERE tracker_id = ? AND item_id = ?', key.split('|'));
    else
      db.run('INSERT OR REPLACE INTO tracker_links(tracker_id, item_id, json) VALUES (?,?,?)', [
        a.trackerId,
        a.itemId,
        JSON.stringify(a),
      ]);
    out.push({ type: 'trackerLink', id: a === undefined ? key : trackerLinkKey(a), kind: k });
  }
  for (const key of t.overlays) {
    const b = before.overlays.get(key);
    const a = after.overlays.get(key);
    const k = kindOf(b, a);
    if (k === null) continue;
    if (a === undefined)
      db.run('DELETE FROM overlays WHERE user_id = ? AND item_id = ?', key.split('|'));
    else
      db.run('INSERT OR REPLACE INTO overlays(user_id, item_id, json) VALUES (?,?,?)', [
        a.userId,
        a.itemId,
        JSON.stringify(a),
      ]);
    out.push({ type: 'overlay', id: a === undefined ? key : overlayKey(a), kind: k });
  }
  return out;
}
