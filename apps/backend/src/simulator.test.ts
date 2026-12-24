/**
 * Several devices edit and sync in random order, with lost replies. Afterwards every copy must be
 * the same as the server's, and the server's data must still make sense (prompt 08 §11).
 */
import type { Directory, EntityType, Item, Operation } from '@synqroy/core';
import {
  mergeOp,
  syncOnce,
  type LocalStore,
  type SyncView,
  type Transport,
  type Write,
} from '@synqroy/sync';
import fc from 'fast-check';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builder, folder, item } from '../test/fixtures.js';
import { forUser, type UserData } from './data/user.js';
import { SCHEMA } from './storage/schema.js';
import { openSqlite } from './storage/sqlite.js';
import { pull, push } from './sync.js';

const dir = mkdtempSync(join(tmpdir(), 'synqroy-sim-'));
const db = openSqlite(join(dir, 'sim.db'));
await db.exec(SCHEMA);
afterAll(async () => {
  await db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Still open on Windows.
  }
});

class Device {
  private readonly data = new Map<string, Write>();
  private queue: Operation[] = [];
  private at = 0;

  readonly view: SyncView = {
    get: (type, key) => this.data.get(`${type} ${key}`)?.entity ?? undefined,
    directories: () => this.all<Directory>('directory'),
    itemsIn: (ids) =>
      this.all<Item>('item').filter((i) => i.directoryId !== null && ids.has(i.directoryId)),
    findExternal: (extensionId, externalId) =>
      this.all<Item>('item').find(
        (i) => i.source.extensionId === extensionId && i.source.externalId === externalId,
      ),
  };

  all<T>(type: EntityType): T[] {
    return [...this.data.values()].filter((w) => w.type === type).map((w) => w.entity as T);
  }

  snapshot(): unknown {
    return normal([...this.data.values()]);
  }

  edit(op: Operation | undefined): void {
    if (op === undefined) return;
    this.write(mergeOp(this.view, op).writes);
    this.queue.push(op);
  }

  private write(writes: readonly Write[]): void {
    for (const w of writes) {
      if (w.entity === null) this.data.delete(`${w.type} ${w.key}`);
      else this.data.set(`${w.type} ${w.key}`, w);
    }
  }

  readonly store: LocalStore = {
    pending: (limit) => this.queue.slice(0, limit),
    settle: (ops) => {
      const sent = new Set(ops.map((o) => o.opId));
      this.queue = this.queue.filter((o) => !sent.has(o.opId));
    },
    cursor: () => this.at,
    apply: (page) => {
      this.write(page.changes);
      for (const op of this.queue) this.write(mergeOp(this.view, op).writes);
      this.at = page.nextCursor;
    },
    reset: () => {
      this.data.clear();
      this.at = 0;
    },
    wipe: () => {
      this.data.clear();
      this.at = 0;
    },
  };
}

const normal = (writes: readonly Write[]): unknown =>
  writes
    .filter((w) => w.entity !== null)
    .map((w) => {
      const { revision: _r, updatedAt: _u, ...rest } = w.entity as Record<string, unknown>;
      return { ...rest, key: `${w.type} ${w.key}` };
    })
    .sort((a, b) => a.key.localeCompare(b.key));

const transport = (
  user: UserData,
  name: string,
  loseReply: boolean,
  duringPull?: () => void,
): Transport => ({
  push: async (ops) => {
    const results = await push(
      user,
      name,
      JSON.parse(JSON.stringify(ops)) as unknown[],
      Date.now(),
    );
    if (loseReply) throw new Error('offline');
    return results;
  },
  pull: async (cursor) => {
    const page = await pull(user, cursor, 3);
    duringPull?.();
    duringPull = undefined;
    return page;
  },
});

const NAMES = ['Work', 'Home', 'School'];
const nat = fc.nat({ max: 20 });
const action = fc.record({
  device: fc.nat({ max: 2 }),
  kind: fc.constantFrom(
    'folder',
    'item',
    'external',
    'title',
    'tags',
    'delete',
    'restore',
    'move',
    'deleteFolder',
    'restoreFolder',
    'renameFolder',
    'moveFolder',
    'sync',
    'sync',
    'sync',
    'lostReply',
    'midSync',
    'midSync',
  ),
  other: fc.constantFrom(
    'item',
    'title',
    'tags',
    'delete',
    'move',
    'deleteFolder',
    'renameFolder',
    'folder',
  ),
  a: nat,
  b: nat,
});

type Action = typeof action extends fc.Arbitrary<infer T> ? T : never;

const pick = <T>(list: readonly T[], n: number): T | undefined => list[n % (list.length || 1)];

function edit(d: Device, { kind, a, b }: Action, clock: number): void {
  const now = new Date(Date.UTC(2026, 5, 1, 0, 0, clock)).toISOString().replace('.000Z', 'Z');
  const op = builder(now);
  const items = d.all<Item>('item');
  const dirs = d.all<Directory>('directory');
  const live = dirs.filter((x) => x.deletedAt === undefined);
  const target = pick(live, b)?.id ?? null;
  const thing = pick(
    items.filter((i) => i.deletedAt === undefined),
    a,
  );
  const f = pick(live, a);

  if (kind === 'folder') {
    const name = pick(NAMES, a) ?? 'Work';
    const taken = live.some((x) => x.parentId === target && x.name === name);
    if (!taken) d.edit(op.createDirectory(folder(name, target)));
  } else if (kind === 'item') {
    d.edit(op.createItem(item({ directoryId: target })));
  } else if (kind === 'external') {
    const externalId = `p${String(a % 3)}`;
    if (d.view.findExternal('synqroy.leetcode', externalId) === undefined) {
      const source = { kind: 'extension', extensionId: 'synqroy.leetcode', externalId } as const;
      d.edit(op.createItem(item({ source: source as Item['source'] })));
    }
  } else if (kind === 'title' && thing !== undefined) {
    d.edit(op.patchItem(thing, { ...thing, title: `t${String(b)}` }));
  } else if (kind === 'tags' && thing !== undefined) {
    const tag = `tag${String(b % 3)}`;
    const tags = thing.tags.includes(tag)
      ? thing.tags.filter((t) => t !== tag)
      : [...thing.tags, tag];
    d.edit(op.patchItem(thing, { ...thing, tags }));
  } else if (kind === 'delete' && thing !== undefined) {
    d.edit(op.deleteItem(thing));
  } else if (kind === 'restore') {
    const gone = pick(
      items.filter((i) => i.deletedAt !== undefined),
      a,
    );
    const home = dirs.find((x) => x.id === gone?.directoryId);
    if (gone !== undefined && home?.deletedAt === undefined) d.edit(op.restoreItem(gone));
  } else if (kind === 'move' && thing !== undefined && thing.directoryId !== target) {
    d.edit(op.moveItem(thing, target));
  } else if (kind === 'deleteFolder' && f !== undefined) {
    const inside = new Set<string>([f.id]);
    for (let size = 0; size !== inside.size;) {
      size = inside.size;
      for (const x of live) if (x.parentId !== null && inside.has(x.parentId)) inside.add(x.id);
    }
    d.edit({
      ...op.createDirectory(f),
      kind: 'directory.delete',
      payload: {
        deletedAt: now as never,
        directoryIds: [...inside] as never,
        itemIds: d.view
          .itemsIn(inside)
          .filter((i) => i.deletedAt === undefined)
          .map((i) => i.id),
      },
    });
  } else if (kind === 'restoreFolder') {
    const gone = pick(
      dirs.filter((x) => x.deletedAt !== undefined),
      a,
    );
    if (gone === undefined) return;
    const parent = dirs.find((x) => x.id === gone.parentId);
    d.edit({
      ...op.createDirectory(gone),
      kind: 'directory.restore',
      payload: {
        deletedAt: gone.deletedAt as never,
        directoryIds: [gone.id],
        itemIds: [],
        ...(parent?.deletedAt === undefined ? {} : { move: { from: gone.parentId, to: null } }),
      },
    });
  } else if (kind === 'renameFolder' && f !== undefined) {
    const name = pick(NAMES, b) ?? 'Work';
    const taken = live.some((x) => x.parentId === f.parentId && x.name === name);
    if (!taken && name !== f.name) {
      d.edit({
        ...op.createDirectory(f),
        kind: 'directory.rename',
        payload: { from: f.name, to: name },
      });
    }
  } else if (kind === 'moveFolder' && f !== undefined && f.parentId !== target) {
    let at = target as string | null;
    while (at !== null && at !== f.id) at = live.find((x) => x.id === at)?.parentId ?? null;
    if (at === null) {
      d.edit({
        ...op.createDirectory(f),
        kind: 'directory.move',
        payload: { from: f.parentId, to: target, fromSortKey: 'a0', toSortKey: 'a0' },
      });
    }
  }
}

async function checkSense(user: UserData): Promise<void> {
  const changes = await user.changesAfter(0, 100_000);
  const dirs = changes
    .filter((c) => c.type === 'directory' && c.entity !== null)
    .map((c) => c.entity as Directory);
  const items = changes.filter((c) => c.type === 'item' && c.entity !== null);
  const live = new Map(dirs.filter((d) => d.deletedAt === undefined).map((d) => [d.id, d]));
  for (const d of live.values()) {
    const seen = new Set<string>();
    for (let at = d.parentId; at !== null; at = live.get(at)?.parentId ?? null) {
      expect(live.has(at), `folder ${d.name} sits in a deleted folder`).toBe(true);
      expect(seen.has(at), 'folders form a loop').toBe(false);
      seen.add(at);
    }
  }
  const names = [...live.values()].map((d) => `${String(d.parentId)}/${d.name.toLowerCase()}`);
  expect(new Set(names).size, 'two folders with one name').toBe(names.length);
  const external: string[] = [];
  for (const c of items) {
    const i = c.entity as Item;
    if (i.source.externalId !== undefined) external.push(i.source.externalId);
    if (i.deletedAt === undefined && i.directoryId !== null) {
      expect(live.has(i.directoryId), 'a live item sits in a deleted folder').toBe(true);
    }
  }
  expect(new Set(external).size, 'an outside item exists twice').toBe(external.length);
}

describe('sync simulator', () => {
  const runs = Number(process.env.SIM_RUNS ?? 150);

  it('ends with identical, consistent copies', async () => {
    let account = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(action, { minLength: 20, maxLength: 120, size: 'max' }),
        async (actions) => {
          const user = forUser(db, `sim-${String(++account)}`);
          const devices = [new Device(), new Device(), new Device()];
          const sync = async (n: number, lose = false, meanwhile?: () => void) => {
            const d = devices[n];
            if (d === undefined) return;
            try {
              await syncOnce(d.store, transport(user, `d${String(n)}`, lose, meanwhile));
            } catch (error) {
              if (!lose) throw error;
            }
          };
          for (const [clock, step] of actions.entries()) {
            const d = devices[step.device];
            if (step.kind === 'sync') await sync(step.device);
            else if (step.kind === 'lostReply') await sync(step.device, true);
            else if (step.kind === 'midSync' && d !== undefined) {
              // The person keeps editing while the device is waiting for the server.
              await sync(step.device, false, () => {
                edit(d, { ...step, kind: step.other }, clock);
              });
            } else if (d !== undefined) edit(d, step, clock);
          }
          for (let round = 0; round < 2; round++) for (let n = 0; n < 3; n++) await sync(n);

          const truth = normal(await user.changesAfter(0, 100_000));
          for (const d of devices) {
            expect(await d.store.pending(1)).toEqual([]);
            expect(d.snapshot()).toEqual(truth);
          }
          await checkSense(user);
        },
      ),
      { numRuns: runs },
    );
  }, 600_000);
});
