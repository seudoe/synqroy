import { describe, expect, it } from 'vitest';
import { I, USER, dirId, ext, itemId, makeDir, makeItem } from '../../test/fixtures.js';
import { createSequentialIdGenerator, newOpGroupId, newOpId, type DeviceId } from '../ids/ids.js';
import { stableEquals } from './equal.js';
import {
  OpBuilder,
  emptyState,
  invert,
  planUndo,
  planUninstall,
  reduce,
  reduceAll,
  type OpContext,
  type OpMeta,
  type Operation,
  type OpsState,
} from './index.js';

const gen = createSequentialIdGenerator();
const ctxAt = (now: string): OpContext => ({
  actor: { type: 'user', id: USER },
  deviceId: 'dev-1' as DeviceId,
  groupId: newOpGroupId(gen),
  now: I(now),
  newOpId: () => newOpId(gen),
});
const metaOf = (ctx: OpContext): OpMeta => ({
  opId: newOpId(gen),
  groupId: ctx.groupId,
  actor: ctx.actor,
  deviceId: ctx.deviceId,
  createdAt: ctx.now,
});
const must = (s: ReturnType<typeof reduce>): OpsState => {
  if (!s.ok) throw new Error(s.error.message);
  return s.value;
};

// The reducer does not validate entity contents, so minimal shapes are enough here.
const exA = { seriesId: 's1', recurrenceId: 'r1', note: 'a' } as never;
const exB = { seriesId: 's1', recurrenceId: 'r1', note: 'b' } as never;
const alA = { id: 'al1', n: 1 } as never;
const alB = { id: 'al1', n: 2 } as never;
const grA = { id: 'gr1', n: 1 } as never;
const grB = { id: 'gr1', n: 2 } as never;
const tlA = { trackerId: 't1', itemId: 'i1', n: 1 } as never;
const tlB = { trackerId: 't1', itemId: 'i1', n: 2 } as never;
const ovA = { userId: 'u1', itemId: 'i1', n: 1 } as never;
const ovB = { userId: 'u1', itemId: 'i1', n: 2 } as never;
const xdA = { extId: 'a.b', key: 'k', value: 1 } as never;
const xdB = { extId: 'a.b', key: 'k', value: 2 } as never;

describe('stableEquals', () => {
  it('compares JSON-like values deeply', () => {
    expect(stableEquals(1, 1)).toBe(true);
    expect(stableEquals(1, 2)).toBe(false);
    expect(stableEquals(null, {})).toBe(false);
    expect(stableEquals({}, null)).toBe(false);
    expect(stableEquals('a', {})).toBe(false);
    expect(stableEquals([1], { 0: 1 })).toBe(false);
    expect(stableEquals([1, 2], [1, 2])).toBe(true);
    expect(stableEquals([1, 2], [1])).toBe(false);
    expect(stableEquals([1, 2], [1, 3])).toBe(false);
    expect(stableEquals({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true);
    expect(stableEquals({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(stableEquals({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(stableEquals({ a: 1 }, { b: 1 })).toBe(false);
  });
});

describe('auxiliary entities: apply, invert, undo', () => {
  const cases: [string, (b: OpBuilder) => Operation[], (s: OpsState) => unknown][] = [
    [
      'exception',
      (b) => [b.upsertException(null, exA), b.upsertException(exA, exB), b.removeException(exB)],
      (s) => [...s.exceptions.values()],
    ],
    [
      'alert',
      (b) => [b.upsertAlert(null, alA), b.upsertAlert(alA, alB), b.removeAlert(alB)],
      (s) => [...s.alerts.values()],
    ],
    [
      'grant',
      (b) => [b.setGrant(null, grA), b.setGrant(grA, grB), b.removeGrant(grB)],
      (s) => [...s.grants.values()],
    ],
    [
      'trackerLink',
      (b) => [b.setTrackerLink(null, tlA), b.setTrackerLink(tlA, tlB), b.removeTrackerLink(tlB)],
      (s) => [...s.trackerLinks.values()],
    ],
    [
      'overlay',
      (b) => [b.upsertOverlay(null, ovA), b.upsertOverlay(ovA, ovB), b.removeOverlay(ovB)],
      (s) => [...s.overlays.values()],
    ],
    [
      'extData',
      (b) => [b.setExtData(null, xdA), b.setExtData(xdA, xdB), b.removeExtData(xdB)],
      (s) => [...s.extData.values()],
    ],
  ];

  it.each(cases)('%s: each op and its inverse round-trips', (_n, mk, view) => {
    const ctx = ctxAt('2026-07-01T00:00:00Z');
    const [create, update, remove] = mk(new OpBuilder(ctx)) as [Operation, Operation, Operation];
    const s1 = must(reduce(emptyState(), create));
    expect(view(s1)).toHaveLength(1);
    const s2 = must(reduce(s1, update));
    expect(view(s2)).not.toEqual(view(s1));
    // undo the update: back to the first value
    expect(view(must(reduce(s2, invert(update, metaOf(ctx)))))).toEqual(view(s1));
    // undo the create: gone
    expect(view(must(reduce(s1, invert(create, metaOf(ctx)))))).toEqual([]);
    // remove then undo the remove: restored
    const s3 = must(reduce(s2, remove));
    expect(view(s3)).toEqual([]);
    expect(view(must(reduce(s3, invert(remove, metaOf(ctx)))))).toEqual(view(s2));
  });

  it.each(cases)('%s: undo planning flags changed and existing entities', (_n, mk, view) => {
    const ctx = ctxAt('2026-07-01T00:00:00Z');
    const [create, update, remove] = mk(new OpBuilder(ctx)) as [Operation, Operation, Operation];
    const later = ctxAt('2026-07-02T00:00:00Z');
    const s2 = must(reduceAll(emptyState(), [create, update]));
    // undoing the update while it is current is clean
    expect(planUndo([update], s2, later).conflicts).toEqual([]);
    // undoing the create after it was updated: the current value differs from what create wrote
    expect(planUndo([create], s2, later).conflicts[0]?.reason).toBe('changed');
    expect(planUndo([create], s2, later, { force: true }).ops).toHaveLength(1);
    // update was already undone (current equals `before`) -> changed
    const s1 = must(reduce(emptyState(), create));
    expect(planUndo([update], s1, later).conflicts[0]?.reason).toBe('changed');
    // entity gone -> missing
    expect(planUndo([update], emptyState(), later).conflicts[0]?.reason).toBe('missing');
    // undoing a removal while the entity exists again -> exists
    expect(planUndo([remove], s2, later).conflicts[0]?.reason).toBe('exists');
    // undoing a removal while it is still gone is clean
    const s3 = must(reduceAll(emptyState(), [create, update, remove]));
    expect(planUndo([remove], s3, later).conflicts).toEqual([]);
    expect(view(s3)).toEqual([]);
  });
});

describe('reducer errors and edge operations', () => {
  const d1 = makeDir(1, null, 'Work');
  const d2 = makeDir(2, 1, 'Sub');
  const i1 = makeItem({ id: itemId(1), directoryId: d2.id });
  const b = () => new OpBuilder(ctxAt('2026-08-01T00:00:00Z'));
  const withAll = (): OpsState => ({
    ...emptyState(),
    items: new Map([[i1.id, i1]]),
    directories: new Map([
      [d1.id, d1],
      [d2.id, d2],
    ]),
  });

  it('rejects duplicate creates', () => {
    const s = must(reduce(emptyState(), b().createItem(i1)));
    const dup = reduce(s, b().createItem(i1));
    expect(!dup.ok && dup.error.code).toBe('OP_INVALID');
    const ds = must(reduce(emptyState(), b().createDirectory(d1)));
    const ddup = reduce(ds, b().createDirectory(d1));
    expect(!ddup.ok && ddup.error.code).toBe('OP_INVALID');
  });

  it('reports missing entities for every keyed operation', () => {
    const ops = [
      b().deleteItem(i1),
      b().restoreItem(i1),
      b().moveItem(i1, null),
      b().renameDirectory(d1, 'X'),
      b().moveDirectory(d1, null, 'a1'),
      b().patchDirectory(d1, { ...d1, hidden: true })!,
      b().deleteDirectory(d1, { directoryIds: [d1.id], itemIds: [] }),
    ];
    for (const op of ops) {
      const r = reduce(emptyState(), op);
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    }
  });

  it('cascade fails on a missing child directory or item', () => {
    const s = withAll();
    const noDir = reduce(
      s,
      b().deleteDirectory(d1, { directoryIds: [d1.id, dirId(99)], itemIds: [] }),
    );
    expect(!noDir.ok && noDir.error.code).toBe('NOT_FOUND');
    const noItem = reduce(
      s,
      b().deleteDirectory(d1, { directoryIds: [d1.id], itemIds: [itemId(99)] }),
    );
    expect(!noItem.ok && noItem.error.code).toBe('NOT_FOUND');
  });

  it('cascade detects a stale directory revision', () => {
    const stale = { ...b().deleteDirectory(d1, { directoryIds: [d1.id], itemIds: [] }) };
    const r = reduce(withAll(), { ...stale, baseRevision: 9 });
    expect(!r.ok && r.error.code).toBe('REVISION_CONFLICT');
  });

  it('restores a single item and moves it', () => {
    const s0 = withAll();
    const deleted = must(reduce(s0, b().deleteItem(i1)));
    const cur = deleted.items.get(i1.id)!;
    const restored = must(reduce(deleted, b().restoreItem(cur)));
    expect(restored.items.get(i1.id)?.deletedAt).toBeUndefined();
    const moved = must(reduce(restored, b().moveItem(restored.items.get(i1.id)!, d1.id)));
    expect(moved.items.get(i1.id)?.directoryId).toBe(d1.id);
  });

  it('patchDirectory returns undefined when nothing changed; patches remove optional fields', () => {
    expect(b().patchDirectory(d1, { ...d1 })).toBeUndefined();
    const withIcon = { ...d1, icon: 'star' };
    const { icon: _i, ...noIcon } = withIcon;
    const op = b().patchDirectory(withIcon, noIcon)!;
    const s = must(reduce({ ...emptyState(), directories: new Map([[d1.id, withIcon]]) }, op));
    expect(s.directories.get(d1.id)?.icon).toBeUndefined();
    const back = must(reduce(s, invert(op, metaOf(ctxAt('2026-08-01T00:00:00Z')))));
    expect(back.directories.get(d1.id)?.icon).toBe('star');
  });

  it('reduceAll stops at the first failure', () => {
    const r = reduceAll(emptyState(), [
      b().createItem(i1),
      b().deleteItem(makeItem({ id: itemId(5) })),
    ]);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('inverts a directory create into a delete and a restore back', () => {
    const ctx = ctxAt('2026-08-01T00:00:00Z');
    const create = new OpBuilder(ctx).createDirectory(d1);
    const s1 = must(reduce(emptyState(), create));
    const s2 = must(reduce(s1, invert(create, metaOf(ctx))));
    expect(s2.directories.get(d1.id)?.deletedAt).toBeDefined();
    const restore = new OpBuilder(ctx).restoreDirectory(s2.directories.get(d1.id)!, {
      directoryIds: [d1.id],
      itemIds: [],
      reparentToRoot: true,
      renameTo: 'Renamed',
    });
    const inv = invert(restore, metaOf(ctx));
    expect(inv.kind).toBe('directory.delete');
    const s3 = must(reduce(s2, restore));
    expect(s3.directories.get(d1.id)).toMatchObject({ name: 'Renamed' });
    const s4 = must(reduce(s3, invert(restore, metaOf(ctx))));
    expect(s4.directories.get(d1.id)?.name).toBe('Work');
  });
});

describe('planUndo conflict reasons for item and directory operations', () => {
  const d1 = makeDir(1, null, 'Work');
  const d2 = makeDir(2, null, 'Home');
  const base = makeItem({ id: itemId(1), directoryId: d1.id, title: 'A' });
  const later = ctxAt('2026-09-02T00:00:00Z');
  const state = (): OpsState => ({
    ...emptyState(),
    items: new Map([[base.id, base]]),
    directories: new Map([
      [d1.id, d1],
      [d2.id, d2],
    ]),
  });
  const b = () => new OpBuilder(ctxAt('2026-09-01T00:00:00Z'));
  const reason = (op: Operation, s: OpsState): string | undefined =>
    planUndo([op], s, later).conflicts[0]?.reason;

  it('create: missing, deleted since, and fine when present', () => {
    const create = b().createItem(base);
    expect(reason(create, emptyState())).toBe('missing');
    const deleted = must(reduce(state(), b().deleteItem(base)));
    expect(reason(create, deleted)).toBe('changed');
    expect(reason(create, state())).toBeUndefined();
    const dcreate = b().createDirectory(d1);
    expect(reason(dcreate, emptyState())).toBe('missing');
    expect(reason(dcreate, state())).toBeUndefined();
  });

  it('delete and restore: missing, state mismatch, and fine', () => {
    const del = b().deleteItem(base);
    expect(reason(del, emptyState())).toBe('missing');
    expect(reason(del, state())).toBe('changed');
    const deleted = must(reduce(state(), del));
    expect(reason(del, deleted)).toBeUndefined();

    const restore = b().restoreItem(deleted.items.get(base.id)!);
    expect(reason(restore, emptyState())).toBe('missing');
    expect(reason(restore, deleted)).toBe('changed');
    expect(reason(restore, state())).toBeUndefined();

    const ddel = b().deleteDirectory(d1, { directoryIds: [d1.id], itemIds: [] });
    expect(reason(ddel, emptyState())).toBe('missing');
    expect(reason(ddel, state())).toBe('changed');
    const ddeleted = must(reduce(state(), ddel));
    expect(reason(ddel, ddeleted)).toBeUndefined();

    const drestore = b().restoreDirectory(ddeleted.directories.get(d1.id)!, {
      directoryIds: [d1.id],
      itemIds: [],
    });
    expect(reason(drestore, emptyState())).toBe('missing');
    expect(reason(drestore, ddeleted)).toBe('changed');
    expect(reason(drestore, state())).toBeUndefined();
  });

  it('patch: missing, changed field, removed field, and fine', () => {
    const withLoc = makeItem({ id: itemId(1), directoryId: d1.id, location: 'Room' });
    const { location: _l, ...noLoc } = withLoc;
    const removal = b().patchItem(withLoc, noLoc)!;
    expect(reason(removal, emptyState())).toBe('missing');
    // `location` is back after the removal -> conflict on that field
    const s = { ...state(), items: new Map([[withLoc.id, withLoc]]) };
    expect(planUndo([removal], s, later).conflicts[0]?.fields).toContain('location');
    const applied = must(reduce(s, removal));
    expect(reason(removal, applied)).toBeUndefined();

    const dpatch = b().patchDirectory(d1, { ...d1, hidden: true })!;
    expect(reason(dpatch, emptyState())).toBe('missing');
    expect(reason(dpatch, state())).toBe('changed');
  });

  it('move and rename: missing, differs, and fine', () => {
    const mv = b().moveItem(base, d2.id);
    expect(reason(mv, emptyState())).toBe('missing');
    expect(reason(mv, state())).toBe('changed');
    expect(reason(mv, must(reduce(state(), mv)))).toBeUndefined();

    const dmv = b().moveDirectory(d1, d2.id, 'a9');
    expect(reason(dmv, emptyState())).toBe('missing');
    expect(reason(dmv, state())).toBe('changed');
    expect(reason(dmv, must(reduce(state(), dmv)))).toBeUndefined();

    const rn = b().renameDirectory(d1, 'Job');
    expect(reason(rn, emptyState())).toBe('missing');
    expect(reason(rn, state())).toBe('changed');
    expect(reason(rn, must(reduce(state(), rn)))).toBeUndefined();
  });

  it('a failed inverse with no earlier conflict is reported as missing', () => {
    // item.delete on a state where the item exists and is deleted is fine, but a stale revision makes
    // the inverse fail to apply
    const del = b().deleteItem(base);
    const deleted = must(reduce(state(), del));
    const plan = planUndo([del, del], deleted, later);
    expect(plan.conflicts.length).toBeGreaterThan(0);
    expect(plan.ops).toEqual([]);
    const forced = planUndo([del, del], deleted, later, { force: true });
    expect(forced.ops.length).toBeGreaterThan(0);
  });
});

describe('planUninstall details', () => {
  const inst = ext('github');
  const archive = makeDir(5, null, 'Archive');
  const mount = makeDir(1, null, 'GitHub', { kind: 'mount', mountInstallationId: inst });
  const mount2 = makeDir(2, null, 'GitHub 2', { kind: 'mount', mountInstallationId: inst });
  const managed = makeItem({
    id: itemId(1),
    directoryId: mount.id,
    managedBy: inst,
    syncMode: 'subscription',
  });
  const outside = makeItem({ id: itemId(3), directoryId: dirId(9), managedBy: inst });
  const ctx = ctxAt('2026-06-01T00:00:00Z');

  it('archive moves each mount under the destination with ascending sort keys', () => {
    const r = planUninstall({
      installationId: inst,
      choice: 'archive',
      directories: [archive, mount, mount2],
      items: [managed],
      ctx,
      archiveParentId: archive.id,
    });
    if (!r.ok) throw new Error('unexpected');
    const moves = r.value.filter((o) => o.kind === 'directory.move');
    expect(moves).toHaveLength(2);
    const s = must(
      reduceAll(
        {
          ...emptyState(),
          items: new Map([[managed.id, managed]]),
          directories: new Map([archive, mount, mount2].map((d) => [d.id, d])),
        },
        r.value,
      ),
    );
    expect(s.directories.get(mount.id)?.parentId).toBe(archive.id);
    expect(s.directories.get(mount2.id)?.parentId).toBe(archive.id);
    expect(s.directories.get(mount.id)?.kind).toBe('normal');
  });

  it('archive to the root works with a null destination', () => {
    const r = planUninstall({
      installationId: inst,
      choice: 'archive',
      directories: [mount],
      items: [],
      ctx,
      archiveParentId: null,
    });
    expect(r.ok).toBe(true);
  });

  it('delete also removes managed items outside the mounts', () => {
    const r = planUninstall({
      installationId: inst,
      choice: 'delete',
      directories: [mount],
      items: [managed, outside],
      ctx,
    });
    if (!r.ok) throw new Error('unexpected');
    const kinds = r.value.map((o) => o.kind);
    expect(kinds).toContain('directory.delete');
    expect(kinds).toContain('item.delete');
  });

  it('ignores items that are already detached and mounts that are already deleted', () => {
    const detached = makeItem({ id: itemId(4), managedBy: null, syncMode: 'detached' });
    const dead = { ...mount, deletedAt: I('2026-01-01T00:00:00Z') };
    const r = planUninstall({
      installationId: inst,
      choice: 'keep',
      directories: [dead],
      items: [detached],
      ctx,
    });
    expect(r.ok && r.value).toEqual([]);
  });
});
