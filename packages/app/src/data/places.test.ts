/** Places: where an extension's events go, and what the person can change about it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSequentialIdGenerator,
  type Capability,
  type Directory,
  type Instant,
  type Item,
} from '@synqroy/core';
import { DataService } from './service.js';

const EXT = 'acme.contests';
const OTHER = 'acme.other';
let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

const CAPS: Capability[] = [
  'items.read.full',
  'items.create',
  'items.update',
  'items.delete',
  'items.lock',
  'items.provide',
];
const MANIFEST = {
  contributes: {
    mount: { displayName: 'Contests' },
    places: [
      { id: 'cf', title: 'Codeforces', color: 'auto' },
      { id: 'cc', title: 'CodeChef', path: 'Sites/CodeChef' },
    ],
  },
};

function install(id: string, manifest: unknown, mountName: string | null): void {
  svc.ext.installationUpsert({
    id,
    version: '1.0.0',
    dev: false,
    source: 'test',
    sha256: 'x',
    approved: CAPS,
    manageOwnItems: true,
    approvedOrigins: [],
    manifest,
    mountDirectoryId: null,
  });
  if (mountName === null) return;
  const mount = svc.ext.provisionMount(id, mountName, CAPS);
  svc.db.run('UPDATE installations SET mount_directory_id = ? WHERE id = ?', [mount, id]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-places-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
  install(EXT, MANIFEST, 'Contests');
});
afterEach(() => {
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* WAL may be held briefly on Windows */
  }
});

const when = {
  shape: 'interval',
  start: '2026-12-10T10:00:00Z',
  startZone: 'UTC',
  end: '2026-12-10T11:00:00Z',
  endZone: 'UTC',
};
const ev = (id: string, place?: string) => ({
  id,
  title: id,
  temporal: when,
  ...(place === undefined ? {} : { place }),
});
const call = (id: string, m: string, p: unknown) => svc.ext.call(id, m, p);
const set = (events: unknown[], extra: object = {}, collection = 'cf', id = EXT) =>
  call(id, 'provided.set', { collection, events, allowEmpty: true, ...extra });
const dirs = (): Directory[] =>
  svc.db.all('SELECT json FROM directories').map((r) => JSON.parse(String(r.json)) as Directory);
const pathOf = (id: string | null): string => {
  const names: string[] = [];
  for (let cur = id; cur !== null;) {
    const d = dirs().find((x) => x.id === cur);
    if (d === undefined) break;
    names.unshift(d.name);
    cur = d.parentId;
  }
  return names.join('/');
};
const mine = (id = EXT): Item[] =>
  svc.db
    .all('SELECT json FROM items WHERE source_extension_id = ? ORDER BY title', [id])
    .map((r) => JSON.parse(String(r.json)) as Item);
const must = <T>(x: T | undefined): T => {
  if (x === undefined) throw new Error('expected a value');
  return x;
};
const mountId = (id = EXT): string =>
  svc.db.get('SELECT mount_directory_id AS m FROM installations WHERE id = ?', [id])?.m as string;

describe('places', () => {
  it('makes the default path inside the extension folder, with a colour for "auto"', () => {
    expect(set([ev('a')], { place: 'cf' }).ok).toBe(true);
    expect(mine().map((i) => pathOf(i.directoryId))).toEqual(['Contests/Codeforces']);
    const folder = dirs().find((d) => d.name === 'Codeforces');
    expect(folder?.color).toBeDefined();
  });

  it('follows a nested default path, and an event can name its own place', () => {
    set([ev('a', 'cc'), ev('b', 'cf')], {}, 'any');
    expect(mine().map((i) => `${i.title}:${pathOf(i.directoryId)}`)).toEqual([
      'a:Contests/Sites/CodeChef',
      'b:Contests/Codeforces',
    ]);
  });

  it('refuses a place the manifest does not list', () => {
    const r = set([ev('a')], { place: 'nope' });
    expect(r.ok).toBe(false);
    expect(mine()).toHaveLength(0);
  });

  it('makes the extension folder again, never the top level, when it was deleted', () => {
    set([ev('a')], { place: 'cf' });
    expect(svc.directoriesDelete({ id: mountId() }).ok).toBe(true);
    set([ev('a'), ev('b')], { place: 'cf' });
    const live = mine().filter((i) => i.deletedAt === undefined);
    for (const i of live) expect(pathOf(i.directoryId).startsWith('Contests/')).toBe(true);
    expect(dirs().filter((d) => d.name === 'Contests' && d.deletedAt === undefined)).toHaveLength(
      1,
    );
  });

  it('takes a folder of the same name made before places existed, and moves it inside', () => {
    // The old way: a folder named in the call, which can end up at the top level.
    const top = svc.directoriesCreate({ name: 'Codeforces', parentId: null });
    expect(top.ok).toBe(true);
    const old = dirs().find((d) => d.name === 'Codeforces');
    svc.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [
      `provided_dir:${EXT}:cf`,
      must(old).id,
    ]);
    set([ev('a')], { place: 'cf' });
    expect(pathOf(old?.id ?? null)).toBe('Contests/Codeforces');
    expect(dirs().filter((d) => d.name === 'Codeforces')).toHaveLength(1);
  });

  it('lists each place with where it goes and how many events are there', () => {
    set([ev('a'), ev('b')], { place: 'cf' });
    const states = svc.ext.placeStates(EXT);
    expect(states.map((s) => s.id)).toEqual(['cf', 'cc']);
    expect(states[0]).toMatchObject({ isDefault: true, count: 2 });
    expect(states[0]?.path).toEqual(['Contests', 'Codeforces']);
    expect(states[1]).toMatchObject({ isDefault: true, count: 0 });
  });
});

describe('changing a place', () => {
  const folder = (name: string): string => {
    const r = svc.directoriesCreate({ name, parentId: null });
    expect(r.ok).toBe(true);
    return must(dirs().find((d) => d.name === name)).id;
  };

  it('sends new events to the chosen folder, and leaves the old ones when not asked', () => {
    set([ev('a')], { place: 'cf' });
    const to = folder('Mine');
    expect(svc.ext.setPlace(EXT, 'cf', { dirId: to, move: false, onlyOwn: true })).toMatchObject({
      ok: true,
      value: { moved: 0 },
    });
    set([ev('a'), ev('b')], { place: 'cf' });
    expect(mine().map((i) => `${i.title}:${pathOf(i.directoryId)}`)).toEqual([
      'a:Contests/Codeforces',
      'b:Mine',
    ]);
  });

  it('moves what is there along, and then new events go there too', () => {
    set([ev('a'), ev('b')], { place: 'cf' });
    const to = folder('Mine');
    const r = svc.ext.setPlace(EXT, 'cf', { dirId: to, move: true, onlyOwn: true });
    expect(r).toMatchObject({ ok: true, value: { moved: 2 } });
    expect(mine().map((i) => pathOf(i.directoryId))).toEqual(['Mine', 'Mine']);
    set([ev('a'), ev('b'), ev('c')], { place: 'cf' });
    expect(mine().map((i) => pathOf(i.directoryId))).toEqual(['Mine', 'Mine', 'Mine']);
    expect(svc.ext.placeStates(EXT)[0]).toMatchObject({ isDefault: false, count: 3 });
  });

  it("moves only this extension's events when asked, and the person's own with the other choice", () => {
    for (const onlyOwn of [true, false]) {
      const to = folder(onlyOwn ? 'OnlyMine' : 'Everything');
      set([ev(onlyOwn ? 'a' : 'b')], { place: 'cf' });
      const home = must(must(svc.ext.placeStates(EXT)[0]).dirId);
      const made = svc.itemsCreate({
        draft: {
          title: `own-${String(onlyOwn)}`,
          semanticType: 'event',
          temporal: { shape: 'moment', at: '2026-12-10T10:00:00Z', zone: 'UTC' },
          directoryId: home,
        },
      });
      expect(made.ok).toBe(true);
      const r = svc.ext.setPlace(EXT, 'cf', { dirId: to, move: true, onlyOwn });
      expect(r).toMatchObject({ ok: true, value: { moved: onlyOwn ? 1 : 3 } });
      const own = svc.db
        .all('SELECT json FROM items WHERE title = ?', [`own-${String(onlyOwn)}`])
        .map((x) => JSON.parse(String(x.json)) as Item)[0];
      expect(pathOf(own?.directoryId ?? null)).toBe(onlyOwn ? pathOf(home) : pathOf(to));
      svc.ext.setPlace(EXT, 'cf', { dirId: 'default', move: false, onlyOwn: true });
    }
  });

  it('can go back to the default, or to the top level', () => {
    set([ev('a')], { place: 'cf' });
    const to = folder('Mine');
    svc.ext.setPlace(EXT, 'cf', { dirId: to, move: true, onlyOwn: true });
    svc.ext.setPlace(EXT, 'cf', { dirId: 'default', move: true, onlyOwn: true });
    expect(mine().map((i) => pathOf(i.directoryId))).toEqual(['Contests/Codeforces']);
    svc.ext.setPlace(EXT, 'cf', { dirId: null, move: true, onlyOwn: true });
    expect(mine().map((i) => i.directoryId)).toEqual([null]);
  });

  it('forgets a chosen folder that no longer exists and uses the default', () => {
    const to = folder('Mine');
    svc.ext.setPlace(EXT, 'cf', { dirId: to, move: false, onlyOwn: true });
    expect(svc.directoriesDelete({ id: to }).ok).toBe(true);
    set([ev('a')], { place: 'cf' });
    expect(mine().map((i) => pathOf(i.directoryId))).toEqual(['Contests/Codeforces']);
  });

  it('refuses an unknown place or folder', () => {
    expect(svc.ext.setPlace(EXT, 'nope', { dirId: null, move: false, onlyOwn: true }).ok).toBe(
      false,
    );
    expect(svc.ext.setPlace(EXT, 'cf', { dirId: 'ghost', move: false, onlyOwn: true }).ok).toBe(
      false,
    );
  });

  it('gives a place folder made without a colour one of its own, once', () => {
    set([ev('a')], { place: 'cf' });
    const own = () => dirs().filter((d) => d.parentId !== null && d.name === 'Codeforces');
    expect(own()[0]?.color).toBeDefined();
    // As a folder made before the colour existed: nothing of its own, so it looks like its parent.
    svc.db.run(
      "UPDATE directories SET json = json_remove(json, '$.color') WHERE name = 'Codeforces'",
    );
    expect(own()[0]?.color).toBeUndefined();
    set([ev('a')], { place: 'cf' });
    const chosen = own()[0]?.color;
    expect(chosen).toBeDefined();
    set([ev('a')], { place: 'cf' });
    expect(own()[0]?.color).toBe(chosen);
  });

  it('moves an event whose folder is in the Trash to where its place is now', () => {
    set([ev('a')], { place: 'cf' });
    const before = String(mine()[0]?.directoryId);
    // As a folder trashed on another device while its events stayed.
    svc.db.run(
      "UPDATE directories SET deleted_at = '2026-12-10T00:00:00Z', json = json_set(json, '$.deletedAt', '2026-12-10T00:00:00Z') WHERE id = ?",
      [before],
    );
    set([ev('a')], { place: 'cf' });
    const after = String(mine()[0]?.directoryId);
    expect(after).not.toBe(before);
    expect(pathOf(after)).toBe('Contests/Codeforces');
  });

  it('keeps two extensions apart', () => {
    install(OTHER, MANIFEST, 'Other');
    set([ev('a')], { place: 'cf' });
    set([ev('x')], { place: 'cf' }, 'cf', OTHER);
    const to = folder('Mine');
    svc.ext.setPlace(EXT, 'cf', { dirId: to, move: true, onlyOwn: true });
    expect(mine(EXT).map((i) => pathOf(i.directoryId))).toEqual(['Mine']);
    expect(mine(OTHER).map((i) => pathOf(i.directoryId))).toEqual(['Other/Codeforces']);
  });
});
