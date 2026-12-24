/** A conflict the person dismissed must stay gone, even when a full pull delivers it again. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSequentialIdGenerator, type Instant } from '@synqroy/core';
import type { PullPage } from '@synqroy/sync';
import { DataService } from './service.js';

let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-dismiss-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
});
afterEach(() => {
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* WAL may be held briefly on Windows */
  }
});

const conflict = (id: string) => ({
  id,
  type: 'item',
  key: `k-${id}`,
  field: 'directoryId',
  kept: null,
  lost: 'dir-1',
  createdAt: '2026-12-24T02:22:00Z',
});
const page = (...ids: string[]): PullPage =>
  ({
    changes: [],
    conflicts: ids.map(conflict),
    nextCursor: 1,
    hasMore: false,
  }) as unknown as PullPage;

describe('dismissing sync conflicts', () => {
  it('keeps a dismissed one away when a full pull sends it again', () => {
    svc.sync.apply(page('a', 'b'));
    expect(
      svc.sync
        .conflicts()
        .map((c) => c.id)
        .sort(),
    ).toEqual(['a', 'b']);
    svc.sync.dismiss('a');
    expect(svc.sync.conflicts().map((c) => c.id)).toEqual(['b']);
    svc.sync.apply(page('a', 'b', 'c'));
    expect(
      svc.sync
        .conflicts()
        .map((c) => c.id)
        .sort(),
    ).toEqual(['b', 'c']);
  });

  it('dismisses all of them at once, and they stay gone', () => {
    svc.sync.apply(page('a', 'b', 'c'));
    svc.sync.dismissAll();
    expect(svc.sync.conflicts()).toEqual([]);
    svc.sync.apply(page('a', 'b', 'c', 'd'));
    expect(svc.sync.conflicts().map((c) => c.id)).toEqual(['d']);
  });
});
