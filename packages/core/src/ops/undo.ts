import type { DirectoryId, InstallationId, ItemId } from '../ids/ids.js';
import type { Directory } from '../model/entities.js';
import type { Item } from '../model/item.js';
import { domainError, err, ok, type DomainError, type Result } from '../result/result.js';
import { keyBetween } from '../tree/sort-key.js';
import { planDelete, treeOf, type TreeSnapshot } from '../tree/tree.js';
import { OpBuilder, type OpContext } from './builder.js';
import { stableEquals } from './equal.js';
import { invert } from './invert.js';
import { reduce } from './reduce.js';
import { type EntityRef, type OpsState, type Operation } from './types.js';

/** Why an operation can't be undone as it stands. */
export interface UndoConflict {
  readonly opId: Operation['opId'];
  readonly entity: EntityRef;
  readonly reason: 'missing' | 'changed' | 'exists';
  /** For `changed`: the fields whose current value differs from what the operation wrote. */
  readonly fields?: readonly string[];
}

export interface UndoPlan {
  /** Inverse operations in the order to apply them (empty when there are conflicts, unless forced). */
  readonly ops: Operation[];
  readonly conflicts: UndoConflict[];
}

function currentOf(state: OpsState, op: Operation): unknown {
  switch (op.entity.type) {
    case 'item':
      return state.items.get(op.entity.id);
    case 'directory':
      return state.directories.get(op.entity.id);
    case 'exception':
      return state.exceptions.get(op.entity.id);
    case 'alert':
      return state.alerts.get(op.entity.id);
    case 'grant':
      return state.grants.get(op.entity.id);
    case 'trackerLink':
      return state.trackerLinks.get(op.entity.id);
    case 'overlay':
      return state.overlays.get(op.entity.id);
    case 'extData':
      return state.extData.get(op.entity.id);
  }
}

function conflictFor(op: Operation, state: OpsState): UndoConflict | undefined {
  const base = { opId: op.opId, entity: op.entity } as const;
  const cur = currentOf(state, op) as Record<string, unknown> | undefined;
  const missing: UndoConflict = { ...base, reason: 'missing' };
  const changed = (fields?: string[]): UndoConflict => ({
    ...base,
    reason: 'changed',
    ...(fields === undefined ? {} : { fields }),
  });
  switch (op.kind) {
    case 'item.create':
    case 'directory.create':
      return cur === undefined
        ? missing
        : cur.deletedAt === undefined
          ? undefined
          : changed(['deletedAt']);
    case 'item.restore':
      return cur === undefined
        ? missing
        : cur.deletedAt === undefined
          ? undefined
          : changed(['deletedAt']);
    case 'directory.restore':
      return cur === undefined
        ? missing
        : cur.deletedAt === undefined
          ? undefined
          : changed(['deletedAt']);
    case 'item.delete':
    case 'directory.delete':
      return cur === undefined
        ? missing
        : cur.deletedAt !== undefined
          ? undefined
          : changed(['deletedAt']);
    case 'item.patch':
    case 'directory.patch': {
      if (cur === undefined) return missing;
      const fields: string[] = [];
      for (const [k, v] of Object.entries(op.payload.after))
        if (!stableEquals(cur[k], v)) fields.push(k);
      for (const k of op.payload.absentAfter ?? []) if (cur[k] !== undefined) fields.push(k);
      return fields.length > 0 ? changed(fields) : undefined;
    }
    case 'item.move':
      return cur === undefined
        ? missing
        : cur.directoryId === op.payload.to
          ? undefined
          : changed(['directoryId']);
    case 'directory.move':
      return cur === undefined
        ? missing
        : cur.parentId === op.payload.to
          ? undefined
          : changed(['parentId']);
    case 'directory.rename':
      return cur === undefined
        ? missing
        : cur.name === op.payload.to
          ? undefined
          : changed(['name']);
    case 'exception.upsert':
    case 'alert.upsert':
    case 'grant.set':
    case 'trackerLink.set':
    case 'overlay.upsert':
    case 'extData.set':
      return cur === undefined
        ? missing
        : stableEquals(cur, op.payload.after)
          ? undefined
          : changed();
    case 'exception.remove':
    case 'alert.remove':
    case 'grant.remove':
    case 'trackerLink.remove':
    case 'overlay.remove':
    case 'extData.remove':
      return cur === undefined ? undefined : { ...base, reason: 'exists' };
  }
}

/**
 * Plans the undo of an operation group (prompt 02 §13.1). The inverse operations run in reverse
 * order. If an entity's current values differ from what the group wrote **on the same fields**,
 * that is a conflict (someone changed it since); changes to other fields are not. With
 * conflicts, `ops` is empty unless `force` is set.
 */
export function planUndo(
  group: readonly Operation[],
  current: OpsState,
  ctx: OpContext,
  opts: { force?: boolean } = {},
): UndoPlan {
  const ops: Operation[] = [];
  const conflicts: UndoConflict[] = [];
  let sim = current;
  for (const original of [...group].reverse()) {
    const c = conflictFor(original, sim);
    if (c !== undefined) conflicts.push(c);
    const rev = revisionOf(sim, original);
    const inv = invert(original, {
      opId: ctx.newOpId(),
      groupId: ctx.groupId,
      actor: ctx.actor,
      deviceId: ctx.deviceId,
      createdAt: ctx.now,
      ...(rev === undefined ? {} : { baseRevision: rev }),
    });
    const next = reduce(sim, inv);
    if (next.ok) {
      sim = next.value;
      ops.push(inv);
    } else if (c === undefined) {
      conflicts.push({ opId: original.opId, entity: original.entity, reason: 'missing' });
    }
  }
  return { ops: conflicts.length > 0 && opts.force !== true ? [] : ops, conflicts };
}

function revisionOf(state: OpsState, op: Operation): number | undefined {
  if (op.entity.type === 'item') return state.items.get(op.entity.id)?.revision;
  if (op.entity.type === 'directory') return state.directories.get(op.entity.id)?.revision;
  return undefined;
}

export type UninstallChoice = 'keep' | 'archive' | 'delete';

/**
 * Operations for removing an extension (prompt 02 §8): its mount directories and the items it
 * manages are kept (detached), archived under `archiveParentId`, or deleted.
 */
export function planUninstall(input: {
  readonly installationId: InstallationId;
  readonly choice: UninstallChoice;
  readonly directories: readonly Directory[];
  readonly items: readonly Item[];
  readonly ctx: OpContext;
  /** Where archived mounts go (`archive` only). */
  readonly archiveParentId?: DirectoryId | null;
}): Result<Operation[], DomainError<'VALIDATION_FAILED'>> {
  const { installationId, choice, items, ctx } = input;
  const b = new OpBuilder(ctx);
  const tree: TreeSnapshot = treeOf(input.directories);
  const mounts = input.directories.filter(
    (d) =>
      d.kind === 'mount' && d.mountInstallationId === installationId && d.deletedAt === undefined,
  );
  const managed = items.filter((i) => i.managedBy === installationId && i.deletedAt === undefined);
  const ops: Operation[] = [];

  if (choice === 'delete') {
    const gone = new Set<ItemId>();
    for (const m of mounts) {
      const plan = planDelete(tree, items, m.id);
      for (const id of plan.itemIds) gone.add(id);
      ops.push(b.deleteDirectory(m, plan));
    }
    for (const it of managed) if (!gone.has(it.id)) ops.push(b.deleteItem(it));
    return ok(ops);
  }

  if (choice === 'archive' && input.archiveParentId === undefined) {
    return err(domainError('VALIDATION_FAILED', 'Archiving needs a destination directory.'));
  }
  for (const it of managed) {
    const { locked: _unlocked, ...free } = it;
    const next: Item = { ...free, managedBy: null, syncMode: 'detached' };
    const op = b.patchItem(it, next);
    if (op !== undefined) ops.push(op);
  }
  let lastKey: string | null = null;
  for (const m of mounts) {
    const { mountInstallationId: _drop, ...rest } = m;
    const normal: Directory = { ...rest, kind: 'normal' };
    const patch = b.patchDirectory(m, normal);
    if (patch !== undefined) ops.push(patch);
    if (choice === 'archive') {
      lastKey = keyBetween(lastKey, null);
      ops.push(
        b.moveDirectory(
          { ...normal, revision: m.revision + 1 },
          input.archiveParentId ?? null,
          lastKey,
        ),
      );
    }
  }
  return ok(ops);
}
