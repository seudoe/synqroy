/**
 * The engine and the wire format. The merge rules are tested against the real server and the
 * multi-device simulator in apps/backend.
 */
import type { Operation } from '@synqroy/core';
import { describe, expect, it } from 'vitest';
import { nextBatch, syncOnce, type LocalStore, type Transport } from './engine.js';
import { mergeOp, type SyncView } from './merge.js';
import { MAX_PUSH_BYTES, parseOperation, type Change, type PullPage } from './wire.js';

const op = (n: number, title = 'x'): Operation => ({
  opId: `op-${String(n)}` as Operation['opId'],
  groupId: 'g' as Operation['groupId'],
  actor: { type: 'user', id: '0190a000-0000-7000-8000-000000000001' as never },
  deviceId: 'd' as Operation['deviceId'],
  createdAt: '2026-06-01T00:00:00Z' as Operation['createdAt'],
  entity: { type: 'item', id: 'i1' },
  kind: 'item.patch',
  payload: { before: { title: 'old' }, after: { title } },
});

const change = (seq: number): Change => ({
  type: 'item',
  key: `k${String(seq)}`,
  entity: null,
  seq,
});

function store(queue: Operation[]) {
  const seen = { applied: [] as PullPage[], resets: 0, wipes: 0 };
  const local: LocalStore = {
    pending: (n) => queue.slice(0, n),
    settle: (ops) => {
      queue.splice(0, ops.length);
    },
    cursor: () => 7,
    apply: (page) => {
      seen.applied.push(page);
    },
    reset: () => {
      seen.resets += 1;
    },
    wipe: () => {
      seen.wipes += 1;
    },
  };
  return { local, seen };
}

const accept: Transport['push'] = (ops) =>
  Promise.resolve(ops.map((o, i) => ({ opId: o.opId, status: i === 0 ? 'rejected' : 'applied' })));

describe('engine', () => {
  it('sets aside a change too large to send instead of getting stuck', async () => {
    const huge = {
      opId: 'huge',
      payload: { text: 'x'.repeat(MAX_PUSH_BYTES) },
    } as unknown as Operation;
    const { local } = store([huge]);
    const summary = await syncOnce(local, {
      push: () => Promise.reject(new Error('must not be sent')),
      pull: () => Promise.resolve({ changes: [], conflicts: [], nextCursor: 0, hasMore: false }),
    });
    expect(summary).toMatchObject({ pushed: 1, rejected: 1 });
    expect(await local.pending(1)).toEqual([]);
  });

  it('sends in batches of 50, then applies every page at once', async () => {
    const { local, seen } = store(Array.from({ length: 120 }, (_, n) => op(n)));
    const summary = await syncOnce(local, {
      push: accept,
      pull: (cursor) =>
        Promise.resolve(
          cursor === 7
            ? { changes: [change(8)], conflicts: [], nextCursor: 8, hasMore: true }
            : { changes: [change(9)], conflicts: [], nextCursor: 9, hasMore: false },
        ),
    });
    expect(summary).toMatchObject({ pushed: 120, rejected: 3, pulled: 2 });
    expect(seen.applied).toHaveLength(1);
    expect(seen.applied[0]?.nextCursor).toBe(9);
  });

  it('starts over from zero when the server asks, but only once', async () => {
    const { local, seen } = store([]);
    await syncOnce(local, {
      push: accept,
      pull: (cursor) =>
        Promise.resolve(
          cursor === 7 ? 'resync' : { changes: [], conflicts: [], nextCursor: 3, hasMore: false },
        ),
    });
    expect(seen.resets).toBe(1);
    await expect(
      syncOnce(local, { push: accept, pull: () => Promise.resolve('resync') }),
    ).rejects.toThrow('twice');
    expect(seen.resets).toBe(1);
  });

  it('drops its own data, not only its position, when the account was wiped', async () => {
    const { local, seen } = store([]);
    await syncOnce(local, {
      push: accept,
      pull: (cursor) =>
        Promise.resolve(
          cursor === 7 ? 'wiped' : { changes: [], conflicts: [], nextCursor: 3, hasMore: false },
        ),
    });
    expect(seen.wipes).toBe(1);
    expect(seen.resets).toBe(0);
  });

  it('stops when an answer is missing, keeping the changes', async () => {
    const queue = [op(1)];
    const { local } = store(queue);
    await expect(
      syncOnce(local, { push: () => Promise.resolve([]), pull: () => Promise.resolve('resync') }),
    ).rejects.toThrow('answer');
    expect(queue).toHaveLength(1);
  });

  it('cuts batches by size, never to nothing', () => {
    const big = op(1, 'y'.repeat(MAX_PUSH_BYTES));
    expect(nextBatch([big, op(2)])).toHaveLength(1);
    expect(nextBatch([op(2), big])).toHaveLength(1);
  });
});

describe('wire format and merge', () => {
  it('accepts known operations and nothing else', () => {
    expect(parseOperation(op(1))).toBeDefined();
    expect(parseOperation({ ...op(1), extra: 1 })).toBeUndefined();
    expect(
      parseOperation({ ...op(1), payload: { before: {}, after: { revision: 9 } } }),
    ).toBeUndefined();
  });

  it('merges tags and metadata instead of replacing them', () => {
    const current = { id: 'i1', revision: 3, tags: ['a', 'theirs'], metadata: { x: 1 } };
    const view: SyncView = {
      get: () => current,
      directories: () => [],
      itemsIn: () => [],
      findExternal: () => undefined,
    };
    const merged = mergeOp(view, {
      ...op(1),
      kind: 'item.patch',
      payload: {
        before: { tags: ['a'], metadata: {} },
        after: { tags: ['mine'], metadata: { y: 2 } as never },
      },
    });
    expect(merged.status).toBe('applied');
    expect(merged.writes[0]?.entity).toMatchObject({
      tags: ['theirs', 'mine'],
      metadata: { x: 1, y: 2 },
      revision: 4,
    });
  });
});
