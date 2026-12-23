/** Locked events and provided events, against the real database. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSequentialIdGenerator,
  type Alert,
  type Capability,
  type Directory,
  type Instant,
  type Item,
  type Operation,
} from '@synqroy/core';
import { DataService } from './service.js';

const EXT = 'acme.contests';
let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

function install(approved: Capability[]): void {
  svc.ext.installationUpsert({
    id: EXT,
    version: '1.0.0',
    dev: false,
    source: 'test',
    sha256: 'x',
    approved,
    manageOwnItems: true,
    approvedOrigins: [],
    manifest: {},
    mountDirectoryId: null,
  });
  const mount = svc.ext.provisionMount(EXT, 'Contests', approved);
  svc.db.run('UPDATE installations SET mount_directory_id = ? WHERE id = ?', [mount, EXT]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-provided-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
  install([
    'items.read.full',
    'items.create',
    'items.update',
    'items.delete',
    'items.lock',
    'items.provide',
  ]);
});
afterEach(() => {
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* WAL may be held briefly on Windows */
  }
});

const when = (hour: number) => ({
  shape: 'interval',
  start: `2026-12-10T${String(hour)}:00:00Z`,
  startZone: 'UTC',
  end: `2026-12-10T${String(hour + 1)}:00:00Z`,
  endZone: 'UTC',
});
const call = (m: string, p: unknown) => svc.ext.call(EXT, m, p);
const code = (r: { ok: boolean; error?: { code: string } }): string =>
  r.ok ? 'OK' : (r.error?.code ?? '?');
const value = <T>(r: { ok: boolean; value?: T; error?: { message: string } }): T => {
  if (!r.ok) throw new Error(r.error?.message);
  return r.value as T;
};
const all = (): Item[] =>
  svc.db
    .all('SELECT json FROM items WHERE source_extension_id = ? ORDER BY title', [EXT])
    .map((r) => JSON.parse(String(r.json)) as Item);

describe('locked events', () => {
  const make = (): string =>
    value<{ id: string }>(
      call('items.upsert', {
        externalId: 'round-1',
        item: { title: 'Round 1', temporal: when(10), locked: true },
      }) as never,
    ).id;

  it('needs its own permission', () => {
    svc.ext.setApproval(EXT, ['items.create', 'items.update'], [], true);
    expect(
      code(
        call('items.upsert', {
          externalId: 'x',
          item: { title: 'x', temporal: when(10), locked: true },
        }),
      ),
    ).toBe('CAPABILITY_MISSING');
    expect(code(call('items.create', { title: 'x', temporal: when(10), locked: true }))).toBe(
      'CAPABILITY_MISSING',
    );
  });

  it.each([
    { title: 'mine now' },
    { temporal: when(15) },
    { description: 'notes' },
    { location: 'home' },
    { url: 'https://example.com/' },
  ])('refuses the person changing %o', (changes) => {
    const id = make();
    expect(code(svc.itemsUpdate({ id, changes }))).toBe('ITEM_LOCKED');
    expect(all()[0]?.title).toBe('Round 1');
  });

  it('refuses taking the lock off', () => {
    const id = make();
    expect(code(svc.itemsUpdate({ id, changes: {}, removeFields: ['locked'] }))).toBe(
      'ITEM_LOCKED',
    );
  });

  it('leaves colour, status and deleting to the person', () => {
    const id = make();
    expect(code(svc.itemsUpdate({ id, changes: { color: '#ff0000' } }))).toBe('OK');
    expect(code(svc.itemsUpdate({ id, changes: { status: 'completed' } }))).toBe('OK');
    expect(code(svc.itemsDelete({ ids: [id] }))).toBe('OK');
  });

  it('lets the extension move it, and unlock it', () => {
    const id = make();
    expect(code(call('items.update', { id, patch: { temporal: when(15) } }))).toBe('OK');
    expect(code(call('items.update', { id, patch: { locked: false } }))).toBe('OK');
    expect(code(svc.itemsUpdate({ id, changes: { title: 'mine now' } }))).toBe('OK');
  });

  it('refuses one occurrence being retitled or moved', () => {
    const id = value<{ id: string }>(
      call('items.create', {
        title: 'Weekly',
        temporal: when(10),
        recurrence: { kind: 'rule', rrule: 'FREQ=WEEKLY' },
        locked: true,
      }) as never,
    ).id;
    const at = '2026-12-17T10:00:00Z';
    expect(
      code(svc.itemsEditOccurrence({ seriesId: id, recurrenceId: at, changes: { title: 'no' } })),
    ).toBe('ITEM_LOCKED');
    expect(
      code(
        svc.itemsEditOccurrence({
          seriesId: id,
          recurrenceId: at,
          changes: { status: 'completed' },
        }),
      ),
    ).toBe('OK');
    expect(
      code(svc.itemsCancelOccurrence({ seriesId: id, recurrenceId: at, cancelled: true })),
    ).toBe('OK');
  });

  it('unlocks everything when the extension is uninstalled', () => {
    const id = make();
    svc.ext.uninstall(EXT, false);
    expect(all()[0]?.locked).toBeUndefined();
    expect(code(svc.itemsUpdate({ id, changes: { title: 'mine now' } }))).toBe('OK');
  });
});

describe('a folder for each collection', () => {
  const ev = (id: string) => ({ id, title: id, temporal: when(10) });
  const set = (events: unknown[], folder?: string) =>
    value(
      call('provided.set', {
        collection: 'lc',
        events,
        allowEmpty: true,
        ...(folder === undefined ? {} : { folder }),
      }) as never,
    );
  const folders = (): { id: string; name: string; parentId: string | null }[] =>
    svc.db
      .all('SELECT json FROM directories')
      .map((r) => JSON.parse(String(r.json)) as never as Directory)
      .filter((d) => d.deletedAt === undefined);
  const named = (name: string) => folders().find((d) => d.name === name);

  it('puts events in it, moving earlier ones once, and removes it when empty', () => {
    set([ev('a')]);
    const mount = all()[0]?.directoryId;
    set([ev('a'), ev('b')], 'LeetCode');
    expect(named('LeetCode')?.parentId).toBe(mount);
    expect(all().map((i) => i.directoryId)).toEqual([named('LeetCode')?.id, named('LeetCode')?.id]);
    set([], 'LeetCode');
    expect(named('LeetCode')).toBeUndefined();
    set([ev('a')], 'LeetCode');
    expect(all()[0]?.directoryId).toBe(named('LeetCode')?.id);
  });

  it('keeps a renamed folder, and goes with the extension', () => {
    set([ev('a')], 'LeetCode');
    const id = named('LeetCode')?.id ?? '';
    expect(svc.directoriesRename({ id, name: 'LC' }).ok).toBe(true);
    set([ev('a'), ev('b')], 'LeetCode');
    expect(named('LeetCode')).toBeUndefined();
    expect(all().map((i) => i.directoryId)).toEqual([id, id]);
    svc.ext.uninstall(EXT, false);
    expect(named('LC')).toBeUndefined();
  });
});

describe('what the person put in the Trash', () => {
  const ev = (id: string) => ({ id, title: id, temporal: when(10) });
  const set = (events: unknown[], extra: object = {}) =>
    value<{ trashed: number; updated: number }>(
      call('provided.set', {
        collection: 'un',
        events,
        allowEmpty: true,
        folder: 'Hackathon',
        ...extra,
      }) as never,
    );
  const live = () => all().filter((i) => i.deletedAt === undefined);
  const folderOf = (): string | undefined =>
    svc.db
      .all('SELECT json FROM directories')
      .map((r) => JSON.parse(String(r.json)) as never as Directory)
      .find((d) => d.name === 'Hackathon' && d.deletedAt === undefined)?.id;

  it('counts them and leaves them there until the person asks for them back', () => {
    set([ev('a'), ev('b')]);
    expect(code(svc.itemsDelete({ ids: [all()[0]?.id ?? ''] }))).toBe('OK');
    expect(set([ev('a'), ev('b')])).toMatchObject({ trashed: 1 });
    expect(live()).toHaveLength(1);
    expect(set([ev('a'), ev('b')], { bringBack: true })).toMatchObject({ trashed: 0 });
    expect(live()).toHaveLength(2);
    expect(set([ev('a'), ev('b')])).toMatchObject({ trashed: 0 });
  });

  it('makes the folder again when the person deleted it, and puts them in it', () => {
    set([ev('a'), ev('b')]);
    const first = folderOf() ?? '';
    expect(svc.directoriesDelete({ id: first }).ok).toBe(true);
    expect(live()).toHaveLength(0);
    expect(set([ev('a'), ev('b')])).toMatchObject({ trashed: 2 });
    expect(folderOf()).toBeUndefined();
    set([ev('a'), ev('b')], { bringBack: true });
    const again = folderOf();
    expect(again).toBeDefined();
    expect(again).not.toBe(first);
    expect(live().map((i) => i.directoryId)).toEqual([again, again]);
  });

  it("takes the extension's own folder out of the Trash first, so they come back inside it", () => {
    set([ev('a'), ev('b')]);
    const mount = svc.db.get('SELECT mount_directory_id AS m FROM installations WHERE id = ?', [
      EXT,
    ])?.m as string;
    expect(svc.directoriesDelete({ id: mount }).ok).toBe(true);
    expect(live()).toHaveLength(0);
    expect(set([ev('a'), ev('b')])).toMatchObject({ trashed: 2 });
    set([ev('a'), ev('b')], { bringBack: true });
    const dirs = svc.db
      .all('SELECT json FROM directories')
      .map((r) => JSON.parse(String(r.json)) as never as Directory);
    const mountNow = dirs.find((d) => d.id === mount);
    expect(mountNow?.deletedAt).toBeUndefined();
    expect(mountNow?.parentId).toBeNull();
    const folder = dirs.find((d) => d.name === 'Hackathon' && d.deletedAt === undefined);
    expect(folder?.parentId).toBe(mount);
    expect(live().map((i) => i.directoryId)).toEqual([folder?.id, folder?.id]);
    expect(dirs.filter((d) => d.name === 'Hackathon')).toHaveLength(1);
  });
});

describe('colours of folders', () => {
  const ev = (id: string) => ({ id, title: id, temporal: when(10) });
  const make = (collection: string, folder: string, extra: object = {}) =>
    value(
      call('provided.set', { collection, events: [ev(collection)], folder, ...extra }) as never,
    );
  const folderOf = (name: string): Directory | undefined =>
    svc.db
      .all('SELECT json FROM directories')
      .map((r) => JSON.parse(String(r.json)) as never as Directory)
      .find((d) => d.name === name && d.deletedAt === undefined);

  it("leaves a folder without a colour of its own, so it takes its extension's", () => {
    make('one', 'Plain');
    expect(folderOf('Plain')?.color).toBeUndefined();
  });

  it('gives each folder that asks a colour far from the others, and keeps it', () => {
    const mine = value(svc.directoriesCreate({ parentId: null, name: 'Mine' }));
    make('one', 'One', { folderColor: 'auto' });
    make('two', 'Two', { folderColor: 'auto' });
    const colours = [mine.color, folderOf('One')?.color, folderOf('Two')?.color];
    expect(colours.every((c) => c !== undefined)).toBe(true);
    expect(new Set(colours).size).toBe(3);
    // Later calls, with other folders in the calendar, leave the colours it chose.
    value(svc.directoriesCreate({ parentId: null, name: 'Later' }));
    make('one', 'One', { folderColor: 'auto' });
    expect(folderOf('One')?.color).toBe(colours[1]);
  });

  it('gives every new folder of the person a colour, unless they pick one', () => {
    const a = value(svc.directoriesCreate({ parentId: null, name: 'A' }));
    const b = value(svc.directoriesCreate({ parentId: null, name: 'B' }));
    const c = value(svc.directoriesCreate({ parentId: a.id, name: 'C', color: '#112233' }));
    expect(a.color).toBeDefined();
    expect(b.color).not.toBe(a.color);
    expect(c.color).toBe('#112233');
  });
});

describe('provided events', () => {
  const ev = (id: string, title: string, hour = 10) => ({ id, title, temporal: when(hour) });
  const set = (events: unknown[], extra: object = {}) =>
    call('provided.set', { collection: 'holidays', events, ...extra });

  it('needs its permission', () => {
    svc.ext.setApproval(EXT, ['items.create'], [], true);
    expect(code(set([ev('a', 'A')]))).toBe('CAPABILITY_MISSING');
  });

  it('adds, updates and removes to match the list', () => {
    expect(value(set([ev('a', 'A'), ev('b', 'B')]))).toMatchObject({ added: 2 });
    expect(all().map((i) => [i.syncMode, i.locked])).toEqual([
      ['subscription', true],
      ['subscription', true],
    ]);
    const a = all()[0]?.id;
    expect(value(set([ev('a', 'A', 14), ev('c', 'C')]))).toMatchObject({
      added: 1,
      updated: 1,
      removed: 1,
    });
    expect(all().map((i) => i.title)).toEqual(['A', 'C']);
    expect(all()[0]?.id).toBe(a);
    expect(value(set([ev('a', 'A', 14), ev('c', 'C')]))).toMatchObject({ unchanged: 2 });
  });

  it('keeps collections apart', () => {
    set([ev('a', 'A')]);
    call('provided.set', { collection: 'contests', events: [ev('a', 'Z')] });
    set([ev('b', 'B')]);
    expect(all().map((i) => i.title)).toEqual(['B', 'Z']);
  });

  it('keeps what it had when an empty list arrives, unless told that is intended', () => {
    set([ev('a', 'A')]);
    expect(value(set([]))).toMatchObject({ keptPrevious: true });
    expect(all()).toHaveLength(1);
    expect(value(set([], { allowEmpty: true }))).toMatchObject({ removed: 1 });
    expect(all()).toHaveLength(0);
  });

  it('refuses two events with one id', () => {
    expect(code(set([ev('a', 'A'), ev('a', 'B')]))).toBe('VALIDATION_FAILED');
  });

  it('cannot be edited by the person, and stays deleted once they delete it', () => {
    set([ev('a', 'A')]);
    const id = all()[0]?.id ?? '';
    expect(code(svc.itemsUpdate({ id, changes: { temporal: when(15) } }))).toBe('ITEM_LOCKED');
    expect(code(svc.itemsDelete({ ids: [id] }))).toBe('OK');
    set([ev('a', 'A', 16)]);
    expect(all()[0]?.deletedAt).toBeDefined();
  });

  it('keeps the colour the person gave it', () => {
    set([ev('a', 'A')]);
    svc.itemsUpdate({ id: all()[0]?.id ?? '', changes: { color: '#ff0000' } });
    set([ev('a', 'A2')]);
    expect(all()[0]).toMatchObject({ title: 'A2', color: '#ff0000' });
  });

  it('never enters the sync outbox, nor does anything done to them', () => {
    svc.db.run('DELETE FROM outbox');
    set([ev('a', 'A')]);
    const id = all()[0]?.id ?? '';
    svc.itemsUpdate({ id, changes: { status: 'completed' } });
    svc.itemsSetAlerts({
      id,
      alerts: [
        {
          id: '',
          itemId: id,
          kind: 'relative',
          offset: '-PT10M',
          channel: 'notification',
          source: 'user',
          revision: 0,
        } as unknown as Alert,
      ],
    });
    svc.itemsDelete({ ids: [id] });
    set([ev('b', 'B')]);
    expect(svc.db.all('SELECT op_id FROM outbox')).toEqual([]);
  });

  it('is left out when a device first joins an account, and out of folder deletions', () => {
    set([ev('a', 'A')]);
    const item = all()[0];
    svc.sync.link('someone', 'merge');
    const first = svc.sync.pending(1000);
    expect(first.filter((o) => o.entity.type === 'item')).toEqual([]);
    svc.db.run('DELETE FROM outbox');
    svc.directoriesDelete({ id: String(item?.directoryId) });
    const del = svc.sync
      .pending(1000)
      .find(
        (o): o is Extract<Operation, { kind: 'directory.delete' }> => o.kind === 'directory.delete',
      );
    expect(del?.payload.itemIds).toEqual([]);
  });

  it('goes with the extension when it is uninstalled', () => {
    set([ev('a', 'A'), ev('b', 'B')]);
    svc.ext.uninstall(EXT, false);
    expect(all()).toEqual([]);
  });
});

describe('making a copy', () => {
  const provide = () =>
    call('provided.set', {
      collection: 'holidays',
      events: [
        { id: 'a', title: 'A', temporal: when(10) },
        { id: 'b', title: 'B', temporal: when(12) },
      ],
    });

  it('gives an editable personal event and unchecks the original', () => {
    provide();
    const original = all()[0]?.id ?? '';
    const [id = ''] = value(svc.itemsCopy({ ids: [original] })).ids;
    const copy = value(svc.itemsGet({ id }));
    expect(copy.item).toMatchObject({
      title: 'A',
      syncMode: 'none',
      source: { kind: 'personal' },
      copyOf: { id: original, title: 'A' },
    });
    expect(copy.item.hidden).toBeUndefined();
    expect(copy.item.locked).toBeUndefined();
    expect(copy.provider).toBeNull();
    expect(code(svc.itemsUpdate({ id, changes: { temporal: when(15) } }))).toBe('OK');
    const kept = () => value(svc.itemsGet({ id: original })).item;
    expect(kept().deletedAt).toBeUndefined();
    expect(kept().hidden).toBe(true);
    provide();
    expect(kept().hidden).toBe(true);
  });

  it('leaves an unchecked event off the calendar but in its directory', () => {
    provide();
    const id = all()[0]?.id ?? '';
    const shown = () =>
      value(
        svc.itemsWindow({
          start: '2000-01-01T00:00:00Z',
          end: '2100-01-01T00:00:00Z',
          viewerZone: 'UTC',
          directoryIds: null,
        }),
      ).entries.map((e) => String(e.item.id));
    const before = shown();
    expect(value(svc.itemsSetHidden({ ids: [id], hidden: true })).changed).toBe(1);
    expect(shown()).not.toContain(id);
    expect(value(svc.itemsRows()).find((r) => r.id === id)?.hidden).toBe(true);
    expect(value(svc.itemsSetHidden({ ids: [id], hidden: false })).changed).toBe(1);
    expect(shown()).toEqual(before);
  });

  it('copies everything an extension provides in one go', () => {
    provide();
    expect(value(svc.itemsCopy({ extensionId: EXT })).ids).toHaveLength(2);
    expect(value(svc.itemsCopy({ extensionId: EXT })).ids).toEqual([]);
  });

  it('is one step to undo', () => {
    provide();
    const original = all()[0]?.id ?? '';
    svc.itemsCopy({ ids: [original] });
    expect(svc.opsUndo({}).ok).toBe(true);
    expect(value(svc.itemsGet({ id: original })).item.hidden).toBeUndefined();
  });
});

describe('who provides an event', () => {
  const provider = (id: string, source: string) => {
    svc.db.run('UPDATE installations SET manifest = ?, source = ? WHERE id = ?', [
      JSON.stringify({ displayName: 'Contests' }),
      source,
      EXT,
    ]);
    return value(svc.itemsGet({ id })).provider;
  };

  it('names the extension and says when it last delivered', () => {
    call('provided.set', {
      collection: 'h',
      events: [{ id: 'a', title: 'A', temporal: when(10) }],
    });
    expect(provider(all()[0]?.id ?? '', 'zip')).toEqual({
      extensionId: EXT,
      name: 'Contests',
      publisher: 'acme',
      official: false,
      provided: true,
      updatedAt: expect.any(String) as string,
    });
  });

  it('calls only a store-signed package from us official', () => {
    svc.db.run("UPDATE installations SET id = 'synqroy.holidays' WHERE id = ?", [EXT]);
    svc.ext.call('synqroy.holidays', 'provided.set', {
      collection: 'h',
      events: [{ id: 'a', title: 'A', temporal: when(10) }],
    });
    const id = String(svc.db.get('SELECT id FROM items LIMIT 1')?.id);
    const as = (source: string) => {
      svc.db.run('UPDATE installations SET source = ?', [source]);
      return value(svc.itemsGet({ id })).provider?.official;
    };
    expect(as('zip')).toBe(false);
    expect(as('folder')).toBe(false);
    expect(as('store')).toBe(true);
  });
});

describe('the calendar and ticked folders', () => {
  it('shows exactly the ticked folders, and whatever is in none', () => {
    const child = value(
      call('provided.set', {
        collection: 'lc',
        events: [{ id: 'a', title: 'in child', temporal: when(10) }],
        folder: 'LeetCode',
      }) as never,
    );
    expect(child).toMatchObject({ added: 1 });
    const parent = String(svc.db.all('SELECT mount_directory_id AS id FROM installations')[0]?.id);
    const draft = { title: 'loose', semanticType: 'event', temporal: when(12) };
    expect(svc.itemsCreate({ draft }).ok).toBe(true);
    const titles = (exactDirectories: boolean, directoryIds: string[]) => {
      const r = svc.itemsWindow({
        start: '2026-12-10T00:00:00Z',
        end: '2026-12-11T00:00:00Z',
        viewerZone: 'UTC',
        directoryIds,
        exactDirectories,
      });
      return r.value.entries.map((e) => e.item.title).sort();
    };
    expect(titles(false, [parent])).toEqual(['in child']);
    expect(titles(true, [parent])).toEqual(['loose']);
    expect(titles(true, [])).toEqual([]);
  });
});

describe('the extension folder name', () => {
  it('uses a folder that already has the name, whatever its case', () => {
    const made = svc.directoriesCreate({ parentId: null, name: 'unstop' });
    if (!made.ok) throw new Error('setup');
    expect(svc.ext.provisionMount('acme.other', 'Unstop', [])).toBe(made.value.id);
  });

  it('does not take a folder another extension already owns', () => {
    const first = svc.ext.provisionMount('acme.one', 'Shared', []);
    svc.ext.installationUpsert({
      id: 'acme.one',
      version: '1.0.0',
      dev: false,
      source: 'test',
      sha256: 'x',
      approved: [],
      manageOwnItems: true,
      approvedOrigins: [],
      manifest: {},
      mountDirectoryId: first,
    });
    expect(svc.ext.provisionMount('acme.two', 'Shared', [])).not.toBe(first);
  });
});
