import { assertNever } from '../result/result.js';
import type { FieldPatch, OpMeta, Operation, OperationBody } from './types.js';

function swapPatch<F>(p: FieldPatch<F>): FieldPatch<F> {
  return {
    before: p.after,
    after: p.before,
    ...(p.absentAfter === undefined ? {} : { absentBefore: p.absentAfter }),
    ...(p.absentBefore === undefined ? {} : { absentAfter: p.absentBefore }),
  };
}

/** The body that undoes `op` (see {@link invert}). */
export function invertBody(op: Operation, now: OpMeta['createdAt']): OperationBody {
  switch (op.kind) {
    case 'item.create':
      return { kind: 'item.delete', payload: { deletedAt: now } };
    case 'item.patch':
      return { kind: 'item.patch', payload: swapPatch(op.payload) };
    case 'item.delete':
      return { kind: 'item.restore', payload: op.payload };
    case 'item.restore':
      return { kind: 'item.delete', payload: op.payload };
    case 'item.move':
      return { kind: 'item.move', payload: { from: op.payload.to, to: op.payload.from } };
    case 'directory.create':
      return {
        kind: 'directory.delete',
        payload: { deletedAt: now, directoryIds: [op.payload.directory.id], itemIds: [] },
      };
    case 'directory.rename':
      return { kind: 'directory.rename', payload: { from: op.payload.to, to: op.payload.from } };
    case 'directory.move':
      return {
        kind: 'directory.move',
        payload: {
          from: op.payload.to,
          to: op.payload.from,
          fromSortKey: op.payload.toSortKey,
          toSortKey: op.payload.fromSortKey,
        },
      };
    case 'directory.patch':
      return { kind: 'directory.patch', payload: swapPatch(op.payload) };
    case 'directory.delete':
    case 'directory.restore': {
      const p = op.payload;
      const swapped = {
        deletedAt: p.deletedAt,
        directoryIds: p.directoryIds,
        itemIds: p.itemIds,
        ...(p.move === undefined ? {} : { move: { from: p.move.to, to: p.move.from } }),
        ...(p.rename === undefined ? {} : { rename: { from: p.rename.to, to: p.rename.from } }),
      };
      return {
        kind: op.kind === 'directory.delete' ? 'directory.restore' : 'directory.delete',
        payload: swapped,
      };
    }
    case 'exception.upsert':
      return op.payload.before === null
        ? { kind: 'exception.remove', payload: { entity: op.payload.after } }
        : {
            kind: 'exception.upsert',
            payload: { before: op.payload.after, after: op.payload.before },
          };
    case 'exception.remove':
      return { kind: 'exception.upsert', payload: { before: null, after: op.payload.entity } };
    case 'alert.upsert':
      return op.payload.before === null
        ? { kind: 'alert.remove', payload: { entity: op.payload.after } }
        : { kind: 'alert.upsert', payload: { before: op.payload.after, after: op.payload.before } };
    case 'alert.remove':
      return { kind: 'alert.upsert', payload: { before: null, after: op.payload.entity } };
    case 'grant.set':
      return op.payload.before === null
        ? { kind: 'grant.remove', payload: { entity: op.payload.after } }
        : { kind: 'grant.set', payload: { before: op.payload.after, after: op.payload.before } };
    case 'grant.remove':
      return { kind: 'grant.set', payload: { before: null, after: op.payload.entity } };
    case 'trackerLink.set':
      return op.payload.before === null
        ? { kind: 'trackerLink.remove', payload: { entity: op.payload.after } }
        : {
            kind: 'trackerLink.set',
            payload: { before: op.payload.after, after: op.payload.before },
          };
    case 'trackerLink.remove':
      return { kind: 'trackerLink.set', payload: { before: null, after: op.payload.entity } };
    case 'overlay.upsert':
      return op.payload.before === null
        ? { kind: 'overlay.remove', payload: { entity: op.payload.after } }
        : {
            kind: 'overlay.upsert',
            payload: { before: op.payload.after, after: op.payload.before },
          };
    case 'overlay.remove':
      return { kind: 'overlay.upsert', payload: { before: null, after: op.payload.entity } };
    case 'extData.set':
      return op.payload.before === null
        ? { kind: 'extData.remove', payload: { entity: op.payload.after } }
        : { kind: 'extData.set', payload: { before: op.payload.after, after: op.payload.before } };
    case 'extData.remove':
      return { kind: 'extData.set', payload: { before: null, after: op.payload.entity } };
    default:
      return assertNever(op);
  }
}

/**
 * The operation that undoes `op`. Undoing a create soft-deletes the entity (history is kept), so
 * the law `reduce(reduce(s, op), invert(op)) = s` holds up to revisions, `updatedAt` and that
 * tombstone. `meta` supplies the new operation's identity and time.
 */
export function invert(op: Operation, meta: OpMeta): Operation {
  const body = invertBody(op, meta.createdAt);
  return { ...meta, entity: op.entity, ...body };
}
