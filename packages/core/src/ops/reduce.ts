import { domainError, err, ok, type DomainError, type Result } from '../result/result.js';
import type { Alert, Directory, ExtData, Overlay, TrackerLink } from '../model/entities.js';
import type { Item, RecurrenceException } from '../model/item.js';
import type { Grant } from '../model/principal.js';
import type { DirectoryId, ItemId } from '../ids/ids.js';
import {
  exceptionKey,
  overlayKey,
  extDataKey,
  trackerLinkKey,
  type CascadePayload,
  type FieldPatch,
  type OpsState,
  type Operation,
} from './types.js';

export type OpError = DomainError<'NOT_FOUND' | 'REVISION_CONFLICT' | 'OP_INVALID'>;

interface Mutable {
  items: Map<string, Item>;
  directories: Map<string, Directory>;
  exceptions: Map<string, RecurrenceException>;
  alerts: Map<string, Alert>;
  grants: Map<string, Grant>;
  trackerLinks: Map<string, TrackerLink>;
  overlays: Map<string, Overlay>;
  extData: Map<string, ExtData>;
}

const clone = (s: OpsState): Mutable => ({
  items: new Map(s.items),
  directories: new Map(s.directories),
  exceptions: new Map(s.exceptions),
  alerts: new Map(s.alerts),
  grants: new Map(s.grants),
  trackerLinks: new Map(s.trackerLinks),
  overlays: new Map(s.overlays),
  extData: new Map(s.extData),
});

const missing = (what: string, id: string): OpError =>
  domainError('NOT_FOUND', `${what} ${id} does not exist.`, { id });

/** Applies a field patch: sets `after` keys, removes `absentAfter` keys. */
export function applyFieldPatch<T extends object, F extends object>(
  target: T,
  patch: FieldPatch<F>,
): T {
  const drop = new Set(patch.absentAfter ?? []);
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(target)) if (!drop.has(k)) next[k] = v;
  for (const [k, v] of Object.entries(patch.after)) next[k] = v;
  return next as T;
}

function checkRevision(
  op: Operation,
  current: { revision: number },
  what: string,
): OpError | undefined {
  if (op.baseRevision !== undefined && op.baseRevision !== current.revision) {
    return domainError('REVISION_CONFLICT', `${what} changed since you read it.`, {
      expected: op.baseRevision,
      actual: current.revision,
    });
  }
  return undefined;
}

function touchItem(op: Operation, item: Item, changes: Partial<Item>): Item {
  return { ...item, ...changes, revision: item.revision + 1, updatedAt: op.createdAt };
}
function touchDir(op: Operation, dir: Directory, changes: Partial<Directory>): Directory {
  return { ...dir, ...changes, revision: dir.revision + 1, updatedAt: op.createdAt };
}

function withoutDeleted<T extends { deletedAt?: unknown }>(x: T): Omit<T, 'deletedAt'> {
  const { deletedAt: _d, ...rest } = x;
  return rest;
}

function cascade(
  s: Mutable,
  op: Operation,
  p: CascadePayload,
  mode: 'delete' | 'restore',
): OpError | undefined {
  const rootId = op.entity.id;
  const root = s.directories.get(rootId);
  if (root === undefined) return missing('Directory', rootId);
  const conflict = checkRevision(op, root, 'The directory');
  if (conflict !== undefined) return conflict;
  for (const id of p.directoryIds) {
    const d = s.directories.get(id);
    if (d === undefined) return missing('Directory', id);
    const rootChanges: Partial<Directory> = {};
    if (id === rootId) {
      if (p.move !== undefined) rootChanges.parentId = p.move.to;
      if (p.rename !== undefined) rootChanges.name = p.rename.to;
    }
    s.directories.set(
      id,
      mode === 'delete'
        ? touchDir(op, d, { ...rootChanges, deletedAt: p.deletedAt })
        : touchDir(op, withoutDeleted(d), rootChanges),
    );
  }
  for (const id of p.itemIds) {
    const it = s.items.get(id);
    if (it === undefined) return missing('Item', id);
    s.items.set(
      id,
      mode === 'delete'
        ? touchItem(op, it, { deletedAt: p.deletedAt })
        : touchItem(op, withoutDeleted(it), {}),
    );
  }
  return undefined;
}

function applyInPlace(s: Mutable, op: Operation): OpError | undefined {
  switch (op.kind) {
    case 'item.create': {
      if (s.items.has(op.payload.item.id)) {
        return domainError('OP_INVALID', `Item ${op.payload.item.id} already exists.`);
      }
      s.items.set(op.payload.item.id, op.payload.item);
      return undefined;
    }
    case 'item.patch':
    case 'item.delete':
    case 'item.restore':
    case 'item.move': {
      const it = s.items.get(op.entity.id);
      if (it === undefined) return missing('Item', op.entity.id);
      const conflict = checkRevision(op, it, 'The item');
      if (conflict !== undefined) return conflict;
      if (op.kind === 'item.patch') {
        const next = applyFieldPatch(it, op.payload);
        s.items.set(it.id, touchItem(op, next, {}));
      } else if (op.kind === 'item.delete') {
        s.items.set(it.id, touchItem(op, it, { deletedAt: op.payload.deletedAt }));
      } else if (op.kind === 'item.restore') {
        s.items.set(it.id, touchItem(op, withoutDeleted(it), {}));
      } else {
        s.items.set(it.id, touchItem(op, it, { directoryId: op.payload.to }));
      }
      return undefined;
    }
    case 'directory.create': {
      if (s.directories.has(op.payload.directory.id)) {
        return domainError('OP_INVALID', `Directory ${op.payload.directory.id} already exists.`);
      }
      s.directories.set(op.payload.directory.id, op.payload.directory);
      return undefined;
    }
    case 'directory.rename':
    case 'directory.move':
    case 'directory.patch': {
      const d = s.directories.get(op.entity.id);
      if (d === undefined) return missing('Directory', op.entity.id);
      const conflict = checkRevision(op, d, 'The directory');
      if (conflict !== undefined) return conflict;
      if (op.kind === 'directory.rename')
        s.directories.set(d.id, touchDir(op, d, { name: op.payload.to }));
      else if (op.kind === 'directory.move') {
        s.directories.set(
          d.id,
          touchDir(op, d, { parentId: op.payload.to, sortKey: op.payload.toSortKey }),
        );
      } else s.directories.set(d.id, touchDir(op, applyFieldPatch(d, op.payload), {}));
      return undefined;
    }
    case 'directory.delete':
      return cascade(s, op, op.payload, 'delete');
    case 'directory.restore':
      return cascade(s, op, op.payload, 'restore');
    case 'exception.upsert':
      s.exceptions.set(exceptionKey(op.payload.after), op.payload.after);
      return undefined;
    case 'exception.remove':
      s.exceptions.delete(exceptionKey(op.payload.entity));
      return undefined;
    case 'alert.upsert':
      s.alerts.set(op.payload.after.id, op.payload.after);
      return undefined;
    case 'alert.remove':
      s.alerts.delete(op.payload.entity.id);
      return undefined;
    case 'grant.set':
      s.grants.set(op.payload.after.id, op.payload.after);
      return undefined;
    case 'grant.remove':
      s.grants.delete(op.payload.entity.id);
      return undefined;
    case 'trackerLink.set':
      s.trackerLinks.set(trackerLinkKey(op.payload.after), op.payload.after);
      return undefined;
    case 'trackerLink.remove':
      s.trackerLinks.delete(trackerLinkKey(op.payload.entity));
      return undefined;
    case 'overlay.upsert':
      s.overlays.set(overlayKey(op.payload.after), op.payload.after);
      return undefined;
    case 'overlay.remove':
      s.overlays.delete(overlayKey(op.payload.entity));
      return undefined;
    case 'extData.set':
      s.extData.set(extDataKey(op.payload.after), op.payload.after);
      return undefined;
    case 'extData.remove':
      s.extData.delete(extDataKey(op.payload.entity));
      return undefined;
  }
}

/**
 * The pure reference reducer. Revisions and `updatedAt` of items and directories advance on every
 * change; a `baseRevision` that doesn't match is `REVISION_CONFLICT`. Does not validate entity
 * contents (the pipeline does that with the core schemas).
 */
export function reduce(state: OpsState, op: Operation): Result<OpsState, OpError> {
  const s = clone(state);
  const e = applyInPlace(s, op);
  return e === undefined ? ok(s) : err(e);
}

/** Applies several operations in order, stopping at the first failure. */
export function reduceAll(state: OpsState, ops: readonly Operation[]): Result<OpsState, OpError> {
  const s = clone(state);
  for (const op of ops) {
    const e = applyInPlace(s, op);
    if (e !== undefined) return err(e);
  }
  return ok(s);
}

export type { DirectoryId, ItemId };
