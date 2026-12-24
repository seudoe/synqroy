/**
 * The device side of sync: send what is waiting, then take what changed. The same engine runs in
 * the desktop and in the simulator that tests it.
 */
import type { Operation } from '@synqroy/core';
import {
  MAX_PUSH_BYTES,
  type Change,
  type Conflict,
  type PullPage,
  type PushResult,
} from './wire.js';

type Awaitable<T> = T | Promise<T>;

/** May answer directly or later: the desktop keeps its database in another process. */
export interface LocalStore {
  /** Unsent operations, oldest first. */
  pending(limit: number): Awaitable<Operation[]>;
  /** Forget sent operations; keep the rejected ones where the user can see them. */
  settle(ops: readonly Operation[], results: readonly PushResult[]): Awaitable<void>;
  cursor(): Awaitable<number>;
  /** Write a page, re-apply unsent operations on top and move the cursor, in one transaction. */
  apply(page: PullPage): Awaitable<void>;
  /** The server no longer remembers our position: start from zero. */
  reset(): Awaitable<void>;
  /** The account's data was deleted on purpose: drop this device's synced data (after a backup). */
  wipe(): Awaitable<void>;
}

export interface Transport {
  push(ops: readonly Operation[]): Promise<readonly PushResult[]>;
  pull(cursor: number): Promise<PullPage | 'resync' | 'wiped'>;
}

export interface SyncSummary {
  pushed: number;
  pulled: number;
  rejected: number;
  conflicts: number;
}

/** Cuts the next batch to the server's limits (always at least one operation). */
/** Changes sent per request: small, so each answer comes quickly and progress is kept. */
const PUSH_BATCH = 50;

export function nextBatch(ops: readonly Operation[]): Operation[] {
  const batch: Operation[] = [];
  let size = 0;
  for (const op of ops) {
    const length = new TextEncoder().encode(JSON.stringify(op)).length;
    if (batch.length > 0 && size + length > MAX_PUSH_BYTES - 1024) break;
    batch.push(op);
    size += length;
  }
  return batch;
}

const tooBig = (op: Operation): boolean =>
  new TextEncoder().encode(JSON.stringify(op)).length > MAX_PUSH_BYTES - 1024;

export async function syncOnce(store: LocalStore, server: Transport): Promise<SyncSummary> {
  const summary: SyncSummary = { pushed: 0, pulled: 0, rejected: 0, conflicts: 0 };
  for (;;) {
    const batch = nextBatch(await store.pending(PUSH_BATCH));
    if (batch.length === 0) break;
    // A change no server request can carry is set aside, or it would hold up everything behind it.
    const results: readonly PushResult[] = batch.some(tooBig)
      ? batch.map((op) => ({
          opId: op.opId,
          status: 'rejected',
          code: 'TOO_LARGE',
          message: 'This change is too large to sync.',
        }))
      : await server.push(batch);
    if (results.length !== batch.length) throw new Error('The server did not answer every change.');
    await store.settle(batch, results);
    summary.pushed += batch.length;
    summary.rejected += results.filter((r) => r.status === 'rejected').length;
  }
  // Pages are applied together: a folder can arrive on a later page than the items inside it.
  let cursor = await store.cursor();
  const changes: Change[] = [];
  const conflicts: Conflict[] = [];
  let resync = false;
  let wiped = false;
  for (;;) {
    const page = await server.pull(cursor);
    if (page === 'resync' || page === 'wiped') {
      if (resync) throw new Error('The server asked to start over twice.');
      resync = true;
      wiped = page === 'wiped';
      cursor = 0;
      changes.length = 0;
      conflicts.length = 0;
      continue;
    }
    changes.push(...page.changes);
    conflicts.push(...page.conflicts);
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  if (wiped) await store.wipe();
  else if (resync) await store.reset();
  await store.apply({ changes, conflicts, nextCursor: cursor, hasMore: false });
  summary.pulled = changes.length;
  summary.conflicts = conflicts.length;
  return summary;
}
