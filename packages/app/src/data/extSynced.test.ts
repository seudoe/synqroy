/** What an extension saves for the person (`storage.synced`): it queues for the account and comes back from it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSequentialIdGenerator, type Capability, type Instant } from '@synqroy/core';
import { parseOperation } from '@synqroy/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataService } from './service.js';

const EXT = 'acme.notes';
let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-25T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-extsync-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
  svc.ext.installationUpsert({
    id: EXT,
    version: '1.0.0',
    dev: false,
    source: 'test',
    sha256: 'x',
    approved: ['storage'] as Capability[],
    manageOwnItems: true,
    approvedOrigins: [],
    manifest: {},
    mountDirectoryId: null,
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

const call = (m: string, p: unknown) => {
  const r = svc.ext.call(EXT, m, p) as { ok: boolean; value?: unknown; error?: { code: string } };
  if (!r.ok) throw new Error(r.error?.code ?? 'failed');
  return r.value;
};
const queued = () =>
  svc.sync.pending(100).map((o) => ({
    kind: o.kind,
    key: o.entity.id,
    ok: parseOperation(JSON.parse(JSON.stringify(o))) !== undefined,
  }));
const signIn = (): void => {
  svc.sync.link('user-1', 'merge');
};

describe('storage.synced and the account', () => {
  it('lists every value at once, or those under a prefix', () => {
    call('storage.synced.set', { key: 'joined:1', value: { a: 1 } });
    call('storage.synced.set', { key: 'joined:2', value: { a: 2 } });
    call('storage.synced.set', { key: 'other', value: 3 });
    expect(call('storage.synced.entries', {})).toEqual({
      'joined:1': { a: 1 },
      'joined:2': { a: 2 },
      other: 3,
    });
    expect(call('storage.synced.entries', { prefix: 'joined:' })).toEqual({
      'joined:1': { a: 1 },
      'joined:2': { a: 2 },
    });
  });

  it('queues nothing without an account, and a cache is never queued', () => {
    call('storage.synced.set', { key: 'k', value: 1 });
    expect(svc.sync.pending(10)).toEqual([]);
    signIn();
    call('storage.local.set', { key: 'cache', value: 1 });
    expect(queued()).toEqual([{ kind: 'extData.set', key: `${EXT}|k`, ok: true }]);
  });

  it('queues a set, a delete and a clear once there is an account, and not an unchanged value', () => {
    signIn();
    svc.sync.settle(svc.sync.pending(100), []);
    call('storage.synced.set', { key: 'a|b', value: 1 });
    call('storage.synced.set', { key: 'a|b', value: 1 });
    call('storage.synced.set', { key: 'c', value: 2 });
    expect(queued().map((q) => `${q.kind} ${q.key}`)).toEqual([
      `extData.set ${EXT}|a|b`,
      `extData.set ${EXT}|c`,
    ]);
    svc.sync.settle(svc.sync.pending(100), []);
    call('storage.synced.delete', { key: 'c' });
    call('storage.synced.clear', {});
    expect(queued().map((q) => `${q.kind} ${q.key}`)).toEqual([
      `extData.remove ${EXT}|c`,
      `extData.remove ${EXT}|a|b`,
    ]);
    expect(queued().every((q) => q.ok)).toBe(true);
  });

  it('sends what is here when an account is joined, and drops it when the account replaces it', () => {
    call('storage.synced.set', { key: 'k', value: { n: 1 } });
    svc.sync.link('user-1', 'merge');
    expect(queued()).toEqual([{ kind: 'extData.set', key: `${EXT}|k`, ok: true }]);
    svc.sync.link('user-1', 'replace');
    expect(call('storage.synced.keys', {})).toEqual([]);
    expect(svc.sync.pending(10)).toEqual([]);
  });

  it('keeps what comes from the account, and an unsent change on top of it', () => {
    signIn();
    const page = (entity: object | null, key = 'k') => ({
      changes: [{ type: 'extData' as const, key: `${EXT}|${key}`, entity, seq: 1 }],
      conflicts: [],
      nextCursor: 1,
      hasMore: false,
    });
    svc.sync.apply(page({ extId: EXT, key: 'k', value: { n: 5 } }));
    expect(call('storage.synced.get', { key: 'k' })).toEqual({ n: 5 });
    // A value written here but not yet sent survives the next pull of an older one.
    call('storage.synced.set', { key: 'k', value: { n: 6 } });
    svc.sync.apply(page({ extId: EXT, key: 'k', value: { n: 5 } }));
    expect(call('storage.synced.get', { key: 'k' })).toEqual({ n: 6 });
    svc.sync.settle(svc.sync.pending(10), []);
    svc.sync.apply(page(null));
    expect(call('storage.synced.get', { key: 'k' })).toBeNull();
  });

  it('is removed from the device by a wipe, and a pull does not count as a local change', () => {
    signIn();
    svc.sync.apply({
      changes: [
        { type: 'extData', key: `${EXT}|k`, entity: { extId: EXT, key: 'k', value: 1 }, seq: 1 },
      ],
      conflicts: [],
      nextCursor: 1,
      hasMore: false,
    });
    expect(svc.sync.pending(10)).toEqual([]);
    svc.sync.wipe();
    expect(svc.db.all('SELECT * FROM extension_kv').length).toBe(0);
  });
});
