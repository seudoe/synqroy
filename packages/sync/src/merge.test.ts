/** Each merge rule on its own, over an in-memory account. */
import type { Directory, Item, Operation } from '@synqroy/core';
import { describe, expect, it } from 'vitest';
import { mergeOp, type Merged, type SyncView, type Write } from './merge.js';

const NOW = '2026-06-02T00:00:00Z';
const GONE = '2026-06-01T00:00:00Z';

const item = (id: string, more: Record<string, unknown> = {}) =>
  ({
    id,
    directoryId: null,
    title: 't',
    tags: [],
    source: { kind: 'personal' },
    revision: 1,
    ...more,
  }) as unknown as Item;
const dir = (id: string, parentId: string | null = null, more: Record<string, unknown> = {}) =>
  ({ id, parentId, name: id, sortKey: 'a0', revision: 1, ...more }) as unknown as Directory;

function account(...writes: Write[]) {
  const data = new Map(writes.map((w) => [`${w.type} ${w.key}`, w]));
  const all = <T>(type: string): T[] =>
    [...data.values()].filter((w) => w.type === type).map((w) => w.entity as T);
  const view: SyncView = {
    get: (type, key) => data.get(`${type} ${key}`)?.entity ?? undefined,
    directories: () => all('directory'),
    itemsIn: (ids) => all<Item>('item').filter((i) => ids.has(String(i.directoryId))),
    findExternal: (e, x) =>
      all<Item>('item').find((i) => i.source.extensionId === e && i.source.externalId === x),
  };
  return view;
}
const I = (i: Item): Write => ({ type: 'item', key: i.id, entity: i });
const D = (d: Directory): Write => ({ type: 'directory', key: d.id, entity: d });

const op = (kind: string, id: string, payload: unknown, type = kind.split('.')[0]): Operation =>
  ({
    opId: 'o',
    createdAt: NOW,
    kind,
    payload,
    entity: { type, id },
  }) as unknown as Operation;

const entity = (m: Merged, key: string): Record<string, unknown> =>
  m.writes.find((w) => w.key === key)?.entity as Record<string, unknown>;
const fields = (m: Merged) => m.conflicts.map((c) => c.field);

describe('items', () => {
  it('re-creating the same item changes nothing; a different one wins with a record', () => {
    const view = account(I(item('i', { revision: 4 })));
    expect(mergeOp(view, op('item.create', 'i', { item: item('i') })).writes).toEqual([]);
    const other = mergeOp(view, op('item.create', 'i', { item: item('i', { title: 'new' }) }));
    expect(other.status).toBe('conflict_applied');
    expect(entity(other, 'i')).toMatchObject({ title: 'new', revision: 5 });
  });

  it('does not bring a deleted item back by creating it again', () => {
    const source = { kind: 'extension', extensionId: 'a.b', externalId: '1' };
    const view = account(I(item('old', { source, deletedAt: GONE })));
    const same = mergeOp(view, op('item.create', 'old', { item: item('old', { title: 'x' }) }));
    expect(same.status).toBe('conflict_rejected');
    const twin = mergeOp(view, op('item.create', 'new', { item: item('new', { source }) }));
    expect(twin.alias).toEqual({ from: 'new', to: 'old' });
    expect(entity(twin, 'old')).toMatchObject({ deletedAt: GONE });
    expect(entity(twin, 'new')).toBeNull();
  });

  it('puts things at the top level when their folder is gone', () => {
    const view = account(
      D(dir('f', null, { deletedAt: GONE })),
      I(item('i')),
      I(item('d', { directoryId: 'f', deletedAt: GONE })),
    );
    const created = mergeOp(
      view,
      op('item.create', 'n', { item: item('n', { directoryId: 'f' }) }),
    );
    expect(entity(created, 'n').directoryId).toBeNull();
    expect(fields(created)).toEqual(['directoryId']);
    const moved = mergeOp(view, op('item.move', 'i', { from: null, to: 'f' }));
    expect(moved.writes).toEqual([]);
    const restored = mergeOp(view, op('item.restore', 'd', { deletedAt: GONE }));
    expect(entity(restored, 'd')).toMatchObject({ directoryId: null });
    expect(entity(restored, 'd').deletedAt).toBeUndefined();
  });

  it('records both sides of a field edited twice and handles removals', () => {
    const view = account(I(item('i', { location: 'theirs', metadata: { n: { v: 2 } } })));
    const merged = mergeOp(
      view,
      op('item.patch', 'i', {
        before: { location: 'was', metadata: { n: { v: 1 } } },
        after: { metadata: { n: { v: 3 } } },
        absentAfter: ['location'],
      }),
    );
    expect(fields(merged)).toEqual(['metadata.n', 'location']);
    expect(entity(merged, 'i').location).toBeUndefined();
    expect(entity(merged, 'i').metadata).toEqual({ n: { v: 3 } });
  });

  it('refuses changes to what never existed', () => {
    expect(mergeOp(account(), op('item.delete', 'x', {}))).toMatchObject({
      status: 'rejected',
      code: 'NOT_FOUND',
    });
    expect(mergeOp(account(), op('directory.rename', 'x', {})).status).toBe('rejected');
  });
});

describe('folders', () => {
  const tree = () =>
    account(
      D(dir('a')),
      D(dir('b', 'a')),
      D(dir('c')),
      I(item('in', { directoryId: 'b' })),
      I(item('out')),
    );

  it('numbers a second folder with the same name', () => {
    const made = mergeOp(
      tree(),
      op('directory.create', 'z', { directory: dir('z', null, { name: 'A' }) }),
    );
    expect(entity(made, 'z').name).toBe('A (2)');
    const renamed = mergeOp(tree(), op('directory.rename', 'c', { from: 'old', to: 'a' }));
    expect(entity(renamed, 'c').name).toBe('a (2)');
    expect(fields(renamed)).toEqual(['name']);
  });

  it('refuses a move that would make a loop', () => {
    const merged = mergeOp(
      tree(),
      op('directory.move', 'a', { from: null, to: 'b', toSortKey: 'a1' }),
    );
    expect(merged.status).toBe('conflict_rejected');
    const fine = mergeOp(
      tree(),
      op('directory.move', 'c', { from: 'a', to: 'b', toSortKey: 'a1' }),
    );
    expect(entity(fine, 'c')).toMatchObject({ parentId: 'b', sortKey: 'a1' });
  });

  it('deletes everything inside, including what the sender had not seen', () => {
    const merged = mergeOp(
      tree(),
      op('directory.delete', 'a', { deletedAt: GONE, directoryIds: ['a'], itemIds: [] }),
    );
    expect(merged.writes.map((w) => w.key).sort()).toEqual(['a', 'b', 'in']);
  });

  it('restores what was deleted together', () => {
    const view = account(
      D(dir('a', null, { deletedAt: GONE })),
      D(dir('b', 'a', { deletedAt: GONE })),
      I(item('in', { directoryId: 'b', deletedAt: GONE })),
      I(item('earlier', { directoryId: 'a', deletedAt: '2026-01-01T00:00:00Z' })),
    );
    const merged = mergeOp(
      view,
      op('directory.restore', 'a', { directoryIds: ['a'], itemIds: [] }),
    );
    expect(merged.writes.map((w) => w.key).sort()).toEqual(['a', 'b', 'in']);
  });

  it('merges folder settings and ignores edits to a deleted folder', () => {
    const patched = mergeOp(
      tree(),
      op('directory.patch', 'c', { before: {}, after: { color: '#112233' } }),
    );
    expect(entity(patched, 'c').color).toBe('#112233');
    const gone = account(D(dir('a', null, { deletedAt: GONE })));
    expect(mergeOp(gone, op('directory.patch', 'a', {})).status).toBe('conflict_rejected');
  });
});

describe('records', () => {
  const alert = (minutes: number) => ({ id: 'al', itemId: 'i', minutes });

  it('replaces whole, records an unseen value and removes', () => {
    const view = account({ type: 'alert', key: 'al', entity: alert(5) });
    const merged = mergeOp(
      view,
      op('alert.upsert', 'al', { before: alert(1), after: alert(9) }, 'alert'),
    );
    expect(merged.status).toBe('conflict_applied');
    expect(entity(merged, 'al')).toEqual(alert(9));
    const removed = mergeOp(view, op('alert.remove', 'al', { entity: alert(5) }, 'alert'));
    expect(removed.writes).toEqual([{ type: 'alert', key: 'al', entity: null }]);
  });

  it('keys compound records by their parts', () => {
    for (const [kind, type, value, key] of [
      ['exception.upsert', 'exception', { seriesId: 's', recurrenceId: 'r' }, 's|r'],
      ['trackerLink.set', 'trackerLink', { trackerId: 't', itemId: 'i' }, 't|i'],
      ['overlay.upsert', 'overlay', { userId: 'u', itemId: 'i' }, 'u|i'],
      ['grant.set', 'grant', { id: 'g' }, 'g'],
    ] as const) {
      const merged = mergeOp(account(), op(kind, key, { before: null, after: value }, type));
      expect(merged.writes[0]?.key).toBe(key);
    }
  });
});

describe('extension data', () => {
  const saved = (value: unknown) => ({ extId: 'a.b', key: 'joined|1', value });
  const at = { type: 'extData' as const, key: 'a.b|joined|1' };

  it('keys a value by extension and key, however many bars the key holds', () => {
    const merged = mergeOp(
      account(),
      op('extData.set', at.key, { before: null, after: saved(1) }, 'extData'),
    );
    expect(merged.writes).toEqual([{ ...at, entity: saved(1) }]);
  });

  it('lets the last change win without calling it a conflict', () => {
    const view = account({ ...at, entity: saved(5) });
    const merged = mergeOp(
      view,
      op('extData.set', at.key, { before: saved(1), after: saved(9) }, 'extData'),
    );
    expect(merged.status).toBe('applied');
    expect(merged.conflicts).toEqual([]);
    expect(merged.writes).toEqual([{ ...at, entity: saved(9) }]);
  });

  it('writes nothing when the value is already there, and removes', () => {
    const view = account({ ...at, entity: saved(5) });
    expect(
      mergeOp(view, op('extData.set', at.key, { before: null, after: saved(5) }, 'extData')).writes,
    ).toEqual([]);
    expect(
      mergeOp(view, op('extData.remove', at.key, { entity: saved(5) }, 'extData')).writes,
    ).toEqual([{ ...at, entity: null }]);
  });
});
