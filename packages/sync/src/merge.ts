/**
 * Merging one operation into a state that may have moved on (prompt 02 §13.2). The server uses it
 * to apply a push; a device uses it to put its unsent changes back on top of what it pulled.
 * Later pushes win, and every value they replace is reported as a conflict.
 */
import {
  exceptionKey,
  extDataKey,
  overlayKey,
  stableEquals,
  trackerLinkKey,
  type Directory,
  type EntityType,
  type FieldPatch,
  type Item,
  type Operation,
} from '@synqroy/core';
import type { PushStatus } from './wire.js';

export interface SyncView {
  get(type: EntityType, key: string): object | undefined;
  /** Every directory, deleted ones included. */
  directories(): readonly Directory[];
  /** Items that are in one of these directories. */
  itemsIn(directoryIds: ReadonlySet<string>): readonly Item[];
  findExternal(extensionId: string, externalId: string): Item | undefined;
}

export interface Write {
  readonly type: EntityType;
  readonly key: string;
  readonly entity: object | null;
}

export interface FieldConflict {
  readonly type: EntityType;
  readonly key: string;
  readonly field: string;
  readonly kept: unknown;
  readonly lost: unknown;
}

export interface Merged {
  readonly status: PushStatus;
  readonly writes: readonly Write[];
  readonly conflicts: readonly FieldConflict[];
  /** A create that turned out to be an item the account already has. */
  readonly alias?: { readonly from: string; readonly to: string };
  readonly code?: string;
  readonly message?: string;
}

type Values = Record<string, unknown>;

class Merge {
  readonly writes: Write[] = [];
  readonly conflicts: FieldConflict[] = [];
  alias: Merged['alias'];

  constructor(
    readonly view: SyncView,
    readonly op: Operation,
  ) {}

  done(status?: PushStatus): Merged {
    return {
      status: status ?? (this.conflicts.length > 0 ? 'conflict_applied' : 'applied'),
      writes: this.writes,
      conflicts: this.conflicts,
      ...(this.alias === undefined ? {} : { alias: this.alias }),
    };
  }

  conflict(type: EntityType, key: string, field: string, kept: unknown, lost: unknown): void {
    this.conflicts.push({ type, key, field, kept: kept ?? null, lost: lost ?? null });
  }

  write(type: EntityType, key: string, entity: object | null): void {
    this.writes.push({ type, key, entity });
  }

  /** Writes a changed item or directory with the next revision. */
  touch(type: 'item' | 'directory', current: { id: string; revision: number }, next: object): void {
    this.write(type, current.id, {
      ...next,
      revision: current.revision + 1,
      updatedAt: this.op.createdAt,
    });
  }

  directory(id: string | null): Directory | undefined {
    return id === null ? undefined : this.view.directories().find((d) => d.id === id);
  }

  /** The directory if it can still hold things, otherwise the top level (and say so). */
  liveParent(type: EntityType, key: string, id: string | null): string | null {
    if (id === null) return null;
    const d = this.directory(id);
    if (d !== undefined && d.deletedAt === undefined) return id;
    this.conflict(type, key, 'directoryId', null, id);
    return null;
  }

  /** Two devices can create the same folder name: the later one gets a number. */
  freeName(id: string, parentId: string | null, name: string): string {
    const taken = new Set(
      this.view
        .directories()
        .filter((d) => d.id !== id && d.parentId === parentId && d.deletedAt === undefined)
        .map((d) => d.name.toLowerCase()),
    );
    let candidate = name;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name} (${String(n)})`;
    return candidate;
  }
}

const same = (a: unknown, b: unknown): boolean => stableEquals(a, b);
const withoutKey = (o: Values, key: string): Values => {
  const { [key]: _gone, ...rest } = o;
  return rest;
};
const setOrRemove = (o: Values, key: string, value: unknown): Values =>
  value === undefined ? withoutKey(o, key) : { ...o, [key]: value };

/** Field by field: unchanged-since-read applies cleanly; otherwise it wins and records the loss. */
function patchFields(
  m: Merge,
  type: 'item' | 'directory',
  key: string,
  current: Values,
  patch: FieldPatch<object>,
): Values {
  const before = patch.before as Values;
  const after = patch.after as Values;
  const fields = new Set([...Object.keys(after), ...(patch.absentAfter ?? [])]);
  let next = current;
  for (const f of fields) {
    const old = before[f];
    const wanted = after[f];
    const now = current[f];
    if (f === 'tags') {
      const was = new Set((old as string[] | undefined) ?? []);
      const want = new Set((wanted as string[] | undefined) ?? []);
      const kept = ((now as string[] | undefined) ?? []).filter((t) => !was.has(t) || want.has(t));
      next = { ...next, tags: [...new Set([...kept, ...[...want].filter((t) => !was.has(t))])] };
    } else if (f === 'metadata') {
      const o = (old ?? {}) as Values;
      const w = (wanted ?? {}) as Values;
      let meta = (now ?? {}) as Values;
      for (const ns of new Set([...Object.keys(o), ...Object.keys(w)])) {
        if (same(o[ns], w[ns])) continue;
        if (!same(meta[ns], o[ns]) && !same(meta[ns], w[ns])) {
          m.conflict(type, key, `metadata.${ns}`, w[ns], meta[ns]);
        }
        meta = setOrRemove(meta, ns, w[ns]);
      }
      next = { ...next, metadata: meta };
    } else {
      if (!same(now, old) && !same(now, wanted)) m.conflict(type, key, f, wanted, now);
      next = setOrRemove(next, f, wanted);
    }
  }
  return next;
}

function createItem(m: Merge, item: Item): Merged {
  const existing = m.view.get('item', item.id) as Item | undefined;
  const content = (i: Item): unknown => ({ ...i, revision: 0, updatedAt: 0 });
  if (existing !== undefined) {
    if (same(content(existing), content(item))) return m.done();
    if (existing.deletedAt !== undefined && item.deletedAt === undefined) {
      m.conflict('item', item.id, 'item', null, item);
      return m.done('conflict_rejected');
    }
    m.conflict('item', item.id, 'item', item, existing);
    m.touch('item', existing, item);
    return m.done();
  }
  const { extensionId, externalId } = item.source as { extensionId?: string; externalId?: string };
  const twin =
    item.source.kind === 'extension' && extensionId !== undefined && externalId !== undefined
      ? m.view.findExternal(extensionId, externalId)
      : undefined;
  if (twin !== undefined) {
    // Two devices synced the same outside thing: keep one item.
    const merged = { ...item, id: twin.id, createdAt: twin.createdAt };
    if (twin.deletedAt !== undefined && item.deletedAt === undefined) {
      // The user deleted it; syncing it again does not bring it back.
      m.conflict('item', twin.id, 'item', null, merged);
      m.write('item', twin.id, twin);
    } else if (
      !same(content({ ...twin, directoryId: null }), content({ ...merged, directoryId: null }))
    ) {
      m.conflict('item', twin.id, 'item', merged, twin);
      m.touch('item', twin, { ...merged, directoryId: twin.directoryId });
    } else m.write('item', twin.id, twin);
    m.write('item', item.id, null);
    m.alias = { from: item.id, to: twin.id };
    return m.done();
  }
  m.write('item', item.id, {
    ...item,
    directoryId: m.liveParent('item', item.id, item.directoryId),
  });
  return m.done();
}

function changeItem(m: Merge, op: Operation & { entity: { id: string } }): Merged {
  const key = op.entity.id;
  const current = m.view.get('item', key) as Item | undefined;
  if (current === undefined) return reject('NOT_FOUND', 'The item does not exist.');
  const deleted = current.deletedAt !== undefined;
  if (op.kind === 'item.patch' || op.kind === 'item.move') {
    if (deleted) {
      m.conflict('item', key, 'item', null, op.payload);
      return m.done('conflict_rejected');
    }
  }
  if (op.kind === 'item.patch') {
    const next = patchFields(m, 'item', key, current, op.payload);
    if (!same(next, current)) m.touch('item', current, next);
  } else if (op.kind === 'item.move') {
    const to = m.liveParent('item', key, op.payload.to);
    if (current.directoryId !== op.payload.from && current.directoryId !== to) {
      m.conflict('item', key, 'directoryId', to, current.directoryId);
    }
    if (current.directoryId !== to) m.touch('item', current, { ...current, directoryId: to });
  } else if (op.kind === 'item.delete') {
    if (!deleted) m.touch('item', current, { ...current, deletedAt: op.payload.deletedAt });
  } else if (deleted) {
    const { deletedAt: _gone, ...restored } = current;
    const home = m.liveParent('item', key, restored.directoryId);
    m.touch('item', current, { ...restored, directoryId: home });
  }
  return m.done();
}

/** Is `candidate` inside (or equal to) `id`? */
function isInside(m: Merge, candidate: string | null, id: string): boolean {
  const seen = new Set<string>();
  for (let at = candidate; at !== null && !seen.has(at); at = m.directory(at)?.parentId ?? null) {
    if (at === id) return true;
    seen.add(at);
  }
  return false;
}

function descendants(all: readonly Directory[], root: string): Set<string> {
  const out = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of all) {
      if (d.parentId !== null && out.has(d.parentId) && !out.has(d.id)) {
        out.add(d.id);
        grew = true;
      }
    }
  }
  return out;
}

function changeDirectory(m: Merge, op: Operation): Merged {
  const key = op.entity.id;
  if (op.kind === 'directory.create') {
    if (m.view.get('directory', key) !== undefined) return m.done();
    const d = op.payload.directory;
    const parentId = m.liveParent('directory', key, d.parentId) as Directory['parentId'];
    m.write('directory', key, { ...d, parentId, name: m.freeName(key, parentId, d.name) });
    return m.done();
  }
  const current = m.view.get('directory', key) as Directory | undefined;
  if (current === undefined) return reject('NOT_FOUND', 'The folder does not exist.');
  const deleted = current.deletedAt !== undefined;

  if (op.kind === 'directory.delete') {
    if (deleted) return m.done();
    // Include what other devices added since this device looked.
    const inside = descendants(m.view.directories(), key);
    for (const d of m.view.directories()) {
      if (!inside.has(d.id) || d.deletedAt !== undefined) continue;
      m.touch('directory', d, { ...d, deletedAt: op.payload.deletedAt });
    }
    for (const item of m.view.itemsIn(inside)) {
      if (item.deletedAt !== undefined) continue;
      m.touch('item', item, { ...item, deletedAt: op.payload.deletedAt });
    }
    return m.done();
  }

  if (op.kind === 'directory.restore') {
    // Also bring back what was deleted along with this folder but unknown to this device.
    const directoryIds = new Set<string>(op.payload.directoryIds);
    const itemIds = new Set<string>(op.payload.itemIds);
    if (current.deletedAt !== undefined) {
      const inside = descendants(m.view.directories(), key);
      for (const d of m.view.directories()) {
        if (inside.has(d.id) && d.deletedAt === current.deletedAt) directoryIds.add(d.id);
      }
      for (const i of m.view.itemsIn(inside)) {
        if (i.deletedAt === current.deletedAt) itemIds.add(i.id);
      }
    }
    for (const id of directoryIds) {
      const d = m.view.get('directory', id) as Directory | undefined;
      if (d?.deletedAt === undefined) continue;
      const { deletedAt: _gone, ...restored } = d;
      let next: Directory = restored;
      if (id === key) {
        const wanted = op.payload.move === undefined ? d.parentId : op.payload.move.to;
        const parentId = m.liveParent('directory', id, wanted) as Directory['parentId'];
        const name = m.freeName(id, parentId, op.payload.rename?.to ?? d.name);
        next = { ...next, parentId, name };
      }
      m.touch('directory', d, next);
    }
    for (const id of itemIds) {
      const item = m.view.get('item', id) as Item | undefined;
      if (item?.deletedAt === undefined) continue;
      const { deletedAt: _gone, ...restored } = item;
      m.touch('item', item, restored);
    }
    return m.done();
  }

  if (deleted) {
    m.conflict('directory', key, 'directory', null, op.payload);
    return m.done('conflict_rejected');
  }
  if (op.kind === 'directory.rename') {
    const name = m.freeName(key, current.parentId, op.payload.to);
    if (current.name !== op.payload.from && current.name !== name) {
      m.conflict('directory', key, 'name', name, current.name);
    }
    if (current.name !== name) m.touch('directory', current, { ...current, name });
  } else if (op.kind === 'directory.move') {
    if (isInside(m, op.payload.to, key)) {
      m.conflict('directory', key, 'parentId', current.parentId, op.payload.to);
      return m.done('conflict_rejected');
    }
    const parentId = m.liveParent('directory', key, op.payload.to) as Directory['parentId'];
    if (current.parentId !== op.payload.from && current.parentId !== parentId) {
      m.conflict('directory', key, 'parentId', parentId, current.parentId);
    }
    const name = m.freeName(key, parentId, current.name);
    const next = { ...current, parentId, name, sortKey: op.payload.toSortKey };
    if (!same(next, current)) m.touch('directory', current, next);
  } else if (op.kind === 'directory.patch') {
    const next = patchFields(m, 'directory', key, current, op.payload);
    if (!same(next, current)) m.touch('directory', current, next);
  }
  return m.done();
}

/** Entities that are replaced whole: alerts, exceptions, grants, links and overlays. */
function changeRecord(m: Merge, type: EntityType, key: string, op: Operation): Merged {
  const current = m.view.get(type, key);
  const payload = op.payload as { before?: object | null; after?: object };
  if (payload.after === undefined) {
    if (current !== undefined) m.write(type, key, null);
    return m.done();
  }
  if (current !== undefined && !same(current, payload.after)) {
    if (!same(current, payload.before)) m.conflict(type, key, type, payload.after, current);
  }
  if (!same(current, payload.after)) m.write(type, key, payload.after);
  return m.done();
}

/**
 * What an extension saved for the person, one value per key. The last change to arrive wins and
 * is not a conflict: these are an extension's own notes, not something the person edited twice.
 */
function changeExtData(m: Merge, key: string, op: Operation): Merged {
  const current = m.view.get('extData', key);
  const payload = op.payload as { after?: object };
  if (payload.after === undefined) {
    if (current !== undefined) m.write('extData', key, null);
  } else if (!same(current, payload.after)) m.write('extData', key, payload.after);
  return m.done();
}

function reject(code: string, message: string): Merged {
  return { status: 'rejected', writes: [], conflicts: [], code, message };
}

/** The key under which an entity is stored; for compound entities it comes from the payload. */
function recordKey(op: Operation): string {
  const p = op.payload as { after?: object; entity?: object };
  const value = (p.after ?? p.entity) as never;
  switch (op.entity.type) {
    case 'exception':
      return exceptionKey(value);
    case 'trackerLink':
      return trackerLinkKey(value);
    case 'overlay':
      return overlayKey(value);
    case 'extData':
      return extDataKey(value);
    case 'item':
    case 'directory':
    case 'alert':
    case 'grant':
      return (value as { id: string }).id;
  }
}

export function mergeOp(view: SyncView, op: Operation): Merged {
  const m = new Merge(view, op);
  switch (op.kind) {
    case 'item.create':
      return createItem(m, op.payload.item);
    case 'item.patch':
    case 'item.move':
    case 'item.delete':
    case 'item.restore':
      return changeItem(m, op);
    case 'directory.create':
    case 'directory.rename':
    case 'directory.move':
    case 'directory.patch':
    case 'directory.delete':
    case 'directory.restore':
      return changeDirectory(m, op);
    case 'exception.upsert':
    case 'exception.remove':
    case 'alert.upsert':
    case 'alert.remove':
    case 'grant.set':
    case 'grant.remove':
    case 'trackerLink.set':
    case 'trackerLink.remove':
    case 'overlay.upsert':
    case 'overlay.remove':
      return changeRecord(m, op.entity.type, recordKey(op), op);
    case 'extData.set':
    case 'extData.remove':
      return changeExtData(m, recordKey(op), op);
  }
}
