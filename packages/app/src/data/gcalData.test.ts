/** Which item is which Google event: what to send, what arrived, and that nothing echoes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSequentialIdGenerator, type Instant, type Item } from '@synqroy/core';
import type { GoogleEvent } from '../control/gcalMap.js';
import { gcalOp, readConfig, type Plan, type RemoteResult } from './gcalData.js';
import { DataService } from './service.js';

let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

const op = (name: string, args?: unknown): unknown => {
  const r = gcalOp(svc, name, args);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const plan = (): Plan => op('plan') as Plan;
const remote = (...events: GoogleEvent[]): RemoteResult => op('remote', { events }) as RemoteResult;

const SPAN = {
  shape: 'interval',
  start: '2026-12-22T10:00:00Z',
  startZone: 'UTC',
  end: '2026-12-22T11:00:00Z',
  endZone: 'UTC',
};
function make(title: string, extra: Record<string, unknown> = {}): Item {
  const r = svc.itemsCreate({
    draft: { title, semanticType: 'event', temporal: SPAN, ...extra },
  });
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}
/** Tells the sync that Google now holds each planned item. */
function sendAll(p: Plan = plan()): void {
  let n = 0;
  op('pushed', {
    entries: [...p.creates, ...p.updates].map((e) => ({
      itemId: e.itemId,
      googleId: e.googleId ?? `g${String(++n)}-${e.itemId.slice(-4)}`,
      etag: `etag-${String(e.revision)}`,
      revision: e.revision,
      hash: e.hash,
    })),
  });
}
const linkOf = (itemId: string) =>
  svc.db.get<{ google_id: string; etag: string | null; revision: number }>(
    'SELECT * FROM gcal_links WHERE item_id = ?',
    [itemId],
  );

const timed = (extra: GoogleEvent = {}): GoogleEvent => ({
  id: 'ev1',
  etag: '"1"',
  updated: '2030-01-01T00:00:00Z',
  summary: 'From Google',
  start: { dateTime: '2026-12-23T09:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2026-12-23T10:00:00Z' },
  ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-gcal-'));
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

describe('what goes to Google', () => {
  it('sends a new item once, then a change to it, then its removal', () => {
    const a = make('Standup');
    expect(plan().creates.map((e) => e.itemId)).toEqual([a.id]);
    expect(plan().creates[0]?.event).toMatchObject({ summary: 'Standup' });
    sendAll();
    expect(plan()).toMatchObject({ creates: [], updates: [], deletes: [] });

    svc.itemsUpdate({ id: a.id, changes: { title: 'Standup (moved)' } });
    const next = plan();
    expect(next.updates).toHaveLength(1);
    expect(next.updates[0]?.googleId).toBe(linkOf(a.id)?.google_id);
    sendAll(next);
    expect(plan().updates).toEqual([]);

    svc.itemsDelete({ ids: [a.id] });
    expect(plan().deletes).toEqual([{ itemId: a.id, googleId: linkOf(a.id)?.google_id }]);
    op('unlink', { itemIds: [a.id] });
    expect(plan().deletes).toEqual([]);
  });

  it('sends nothing for a change Google would never see', () => {
    const a = make('Standup');
    sendAll();
    svc.itemsUpdate({ id: a.id, changes: { tags: ['work'], priority: 1 } });
    expect(plan().updates).toEqual([]);
    // And the revision was noted, so it is not looked at again.
    expect(linkOf(a.id)?.revision).toBe(svc.itemsGet({ id: a.id }).ok ? 1 : -1);
  });

  it('leaves out unchecked items, and takes an item away when it is unchecked', () => {
    const a = make('Standup');
    sendAll();
    svc.itemsSetHidden({ ids: [a.id], hidden: true });
    expect(plan().deletes).toHaveLength(1);
    const hidden = make('Not on the calendar');
    svc.itemsSetHidden({ ids: [hidden.id], hidden: true });
    expect(plan().creates).toEqual([]);
  });

  it('can be limited to some folders, and everything inside them', () => {
    const work = svc.directoriesCreate({ parentId: null, name: 'Work' });
    const sub = svc.directoriesCreate({
      parentId: work.ok ? work.value.id : null,
      name: 'Sub',
    });
    const other = svc.directoriesCreate({ parentId: null, name: 'Home' });
    const inWork = make('In work', { directoryId: work.ok ? work.value.id : null });
    const inSub = make('In sub', { directoryId: sub.ok ? sub.value.id : null });
    const inHome = make('At home', { directoryId: other.ok ? other.value.id : null });
    const loose = make('Loose');
    op('setConfig', { patch: { mode: 'only', folders: [work.ok ? work.value.id : ''] } });
    expect(
      plan()
        .creates.map((e) => e.itemId)
        .sort(),
    ).toEqual([inWork.id, inSub.id].sort());
    sendAll();
    // Switching to everything brings in the rest.
    op('setConfig', { patch: { mode: 'all' } });
    expect(
      plan()
        .creates.map((e) => e.itemId)
        .sort(),
    ).toEqual([inHome.id, loose.id].sort());
  });

  it('takes an item out of Google when it leaves the chosen folders', () => {
    const work = svc.directoriesCreate({ parentId: null, name: 'Work' });
    const id = work.ok ? work.value.id : '';
    const a = make('In work', { directoryId: id });
    op('setConfig', { patch: { mode: 'only', folders: [id] } });
    sendAll();
    svc.itemsMove({ ids: [a.id], directoryId: null });
    expect(plan().deletes.map((d) => d.itemId)).toEqual([a.id]);
  });

  it('sends a batch at a time', () => {
    for (let i = 0; i < 130; i++) make(`Item ${String(i)}`);
    const first = plan();
    expect(first.creates).toHaveLength(100);
    expect(first.more).toBe(true);
    sendAll(first);
    expect(plan().creates).toHaveLength(30);
  });

  it('keeps the settings it is given, and refuses nonsense', () => {
    op('setConfig', { patch: { enabled: true, calendarId: 'work@x.com', mode: 'only' } });
    expect(readConfig(svc)).toMatchObject({
      enabled: true,
      calendarId: 'work@x.com',
      mode: 'only',
    });
    expect(gcalOp(svc, 'setConfig', { patch: { mode: 'some' } }).ok).toBe(false);
    expect(gcalOp(svc, 'setConfig', { patch: { nope: 1 } }).ok).toBe(false);
    expect(gcalOp(svc, 'nonsense', {}).ok).toBe(false);
  });
});

describe('what comes from Google', () => {
  it('makes an item in its own folder, and does not send it back', () => {
    expect(remote(timed())).toMatchObject({ created: 1 });
    const found = svc.db.get("SELECT id, directory_id FROM items WHERE title = 'From Google'");
    expect(found).toBeDefined();
    const folder = svc.db.get('SELECT name FROM directories WHERE id = ?', [
      found?.directory_id as string,
    ]);
    expect(folder?.name).toBe('Google Calendar');
    expect(plan()).toMatchObject({ creates: [], updates: [], deletes: [] });
    // The same event again, as Google lists what it sent: nothing happens.
    expect(remote(timed())).toMatchObject({ created: 0, updated: 0 });
  });

  it('puts every event in the one folder, and finds it again after it is removed', () => {
    remote(timed(), timed({ id: 'ev2', summary: 'Second' }));
    const first = svc.db.get('SELECT DISTINCT directory_id AS d FROM items');
    expect(svc.db.all('SELECT DISTINCT directory_id FROM items')).toHaveLength(1);
    svc.directoriesDelete({ id: first?.d as string });
    remote(timed({ id: 'ev3', summary: 'Third' }));
    const third = svc.db.get("SELECT directory_id AS d FROM items WHERE title = 'Third'");
    expect(third?.d).not.toBe(first?.d);
  });

  it('changes the item when Google changed the event', () => {
    remote(timed());
    expect(remote(timed({ etag: '"2"', summary: 'Renamed', description: 'Notes' }))).toMatchObject({
      updated: 1,
    });
    const row = svc.db.get("SELECT json FROM items WHERE title = 'Renamed'");
    expect(JSON.parse(row?.json as string)).toMatchObject({ description: 'Notes' });
    // And a note taken away in Google is taken away here.
    remote(timed({ etag: '"3"', summary: 'Renamed' }));
    const after = svc.db.get("SELECT json FROM items WHERE title = 'Renamed'");
    expect(JSON.parse(after?.json as string)).not.toHaveProperty('description');
    expect(plan()).toMatchObject({ creates: [], updates: [], deletes: [] });
  });

  it('removes the item when the event was deleted in Google', () => {
    remote(timed());
    expect(remote({ id: 'ev1', status: 'cancelled' })).toMatchObject({ deleted: 1 });
    expect(
      svc.db.get("SELECT deleted_at FROM items WHERE title = 'From Google'")?.deleted_at,
    ).not.toBeNull();
    expect(svc.db.get('SELECT COUNT(*) AS n FROM gcal_links')?.n).toBe(0);
    expect(plan().deletes).toEqual([]);
    // An event cancelled that this app never saw is nothing.
    expect(remote({ id: 'unknown', status: 'cancelled' })).toMatchObject({ deleted: 0 });
  });

  it('lets the later edit win when both sides changed', () => {
    const a = make('Mine');
    sendAll();
    const g = linkOf(a.id)?.google_id ?? '';
    svc.itemsUpdate({ id: a.id, changes: { title: 'Mine, edited here' } });
    // Google's change is older than the edit made here: this one stays and goes out.
    expect(
      remote(timed({ id: g, etag: '"x"', summary: 'Old Google', updated: '2020-01-01T00:00:00Z' })),
    ).toMatchObject({ skipped: 1 });
    expect(
      svc.itemsGet({ id: a.id }).ok &&
        svc.db.get('SELECT title FROM items WHERE id = ?', [a.id])?.title,
    ).toBe('Mine, edited here');
    expect(plan().updates.map((e) => e.itemId)).toEqual([a.id]);
    sendAll();
    // A later Google edit wins over the local one.
    svc.itemsUpdate({ id: a.id, changes: { title: 'Local again' } });
    expect(
      remote(
        timed({ id: g, etag: '"y"', summary: 'Newer Google', updated: '2031-01-01T00:00:00Z' }),
      ),
    ).toMatchObject({ updated: 1 });
    expect(svc.db.get('SELECT title FROM items WHERE id = ?', [a.id])?.title).toBe('Newer Google');
  });

  it('keeps what an extension made, and does not take Google edits for it', () => {
    const a = make('Contest');
    svc.db.run("UPDATE items SET json = json_set(json, '$.locked', json('true')) WHERE id = ?", [
      a.id,
    ]);
    sendAll();
    const g = linkOf(a.id)?.google_id ?? '';
    expect(remote(timed({ id: g, etag: '"z"', summary: 'Hijacked' }))).toMatchObject({
      skipped: 1,
    });
    expect(svc.db.get('SELECT title FROM items WHERE id = ?', [a.id])?.title).toBe('Contest');
  });

  it('matches an event it sent earlier whose link was lost, instead of copying it', () => {
    const a = make('Mine');
    sendAll();
    op('unlink', { itemIds: [a.id] });
    expect(
      remote(
        timed({
          id: 'again',
          summary: 'Mine',
          extendedProperties: { private: { synqroyId: a.id } },
        }),
      ),
    ).toMatchObject({ created: 0 });
    expect(linkOf(a.id)?.google_id).toBe('again');
    expect(svc.db.get('SELECT COUNT(*) AS n FROM items')?.n).toBe(1);
  });

  it('matches an item from Google again when only the link was lost', () => {
    remote(timed());
    svc.db.run('DELETE FROM gcal_links');
    expect(plan().creates).toEqual([]);
    expect(svc.db.get('SELECT google_id FROM gcal_links')?.google_id).toBe('ev1');
  });

  describe('after a reinstall, when every link is gone', () => {
    const titles = (): string[] =>
      svc.db
        .all('SELECT title FROM items WHERE deleted_at IS NULL ORDER BY title')
        .map((r) => String(r.title));
    const reinstall = (): void => {
      svc.db.run('DELETE FROM gcal_links');
      svc.db.run("DELETE FROM gcal_meta WHERE key LIKE 'token:%'");
    };

    it('does not copy an event that came from Google', () => {
      remote(timed());
      reinstall();
      expect(remote(timed())).toMatchObject({ created: 0 });
      expect(titles()).toEqual(['From Google']);
      expect(svc.db.get('SELECT google_id FROM gcal_links')?.google_id).toBe('ev1');
      expect(plan().creates).toEqual([]);
    });

    it('does not copy an event this app sent', () => {
      const a = make('Mine');
      sendAll();
      reinstall();
      const out = remote(
        timed({
          id: 'g-mine',
          summary: 'Mine',
          extendedProperties: { private: { synqroyId: a.id } },
        }),
      );
      expect(out).toMatchObject({ created: 0 });
      expect(titles()).toEqual(['Mine']);
    });

    it('matches the same thing on the same day even without any mark', () => {
      make('Dentist');
      sendAll();
      reinstall();
      expect(
        remote(
          timed({
            id: 'plain',
            summary: 'dentist',
            start: { dateTime: '2026-12-22T10:00:00Z', timeZone: 'UTC' },
            end: { dateTime: '2026-12-22T11:00:00Z' },
          }),
        ),
      ).toMatchObject({ created: 0 });
      expect(titles()).toEqual(['Dentist']);
      expect(svc.db.get('SELECT google_id FROM gcal_links')?.google_id).toBe('plain');
    });

    it('swaps the copy for the real item when it arrives after Google was read', () => {
      // Google is read while the account has not yet brought the item back.
      const ev = timed({
        id: 'g-late',
        summary: 'Late',
        extendedProperties: { private: { synqroyId: 'future-id' } },
      });
      expect(remote(ev)).toMatchObject({ created: 1 });
      expect(titles()).toEqual(['Late']);
      // Then the item arrives, under the id Google remembers.
      const arrived = make('Late');
      svc.db.run('UPDATE items SET id = ? WHERE id = ?', ['future-id', arrived.id]);
      const p = plan();
      expect(p.creates).toEqual([]);
      expect(p.deletes).toEqual([]);
      expect(titles()).toEqual(['Late']);
      expect(svc.db.get('SELECT item_id FROM gcal_links')?.item_id).toBe('future-id');
    });
  });

  describe('clearing copies made by a doubled sync', () => {
    const count = (): number => (op('duplicates') as { count: number }).count;

    it('finds none when nothing is doubled', () => {
      make('One');
      remote(timed());
      expect(count()).toBe(0);
    });

    it('keeps the matched one and moves the extra to the Trash', () => {
      const a = make('Twice');
      sendAll();
      // A second copy of the same thing, as an old reinstall made.
      svc.itemsCreateFrom({
        draft: { title: 'Twice', semanticType: 'event', temporal: SPAN },
        source: { kind: 'import', externalId: 'gcal:primary:copy' },
      });
      expect(count()).toBe(1);
      expect((op('removeDuplicates') as { removed: number }).removed).toBe(1);
      expect(count()).toBe(0);
      expect(
        svc.db.get('SELECT deleted_at FROM items WHERE id = ?', [a.id])?.deleted_at,
      ).toBeNull();
      expect(svc.db.get('SELECT COUNT(*) AS n FROM items WHERE deleted_at IS NULL')?.n).toBe(1);
    });

    it('leaves two things the person made themselves alone', () => {
      make('Same');
      make('Same');
      expect(count()).toBe(0);
    });
  });

  it('sends what came from Google back even from a folder that is not chosen', () => {
    const work = svc.directoriesCreate({ parentId: null, name: 'Work' });
    op('setConfig', { patch: { mode: 'only', folders: [work.ok ? work.value.id : ''] } });
    remote(timed());
    const row = svc.db.get("SELECT id FROM items WHERE title = 'From Google'");
    svc.itemsUpdate({ id: row?.id as string, changes: { title: 'Edited here' } });
    expect(plan().deletes).toEqual([]);
    expect(plan().updates).toHaveLength(1);
  });

  it('starts fresh when asked: the items stay, the matches go', () => {
    make('Mine');
    sendAll();
    remote(timed());
    op('reset');
    expect(svc.db.get('SELECT COUNT(*) AS n FROM gcal_links')?.n).toBe(0);
    expect(svc.db.get('SELECT COUNT(*) AS n FROM items')?.n).toBe(2);
  });

  it('counts what is matched and what is waiting', () => {
    make('A');
    make('B');
    sendAll();
    make('C');
    expect(op('counts')).toEqual({ linked: 2, toSend: 1, toRemove: 0, more: false });
  });

  it('remembers where it was up to with Google, per calendar', () => {
    expect(op('token')).toEqual({ token: null });
    op('setToken', { token: 'abc' });
    expect(op('token')).toEqual({ token: 'abc' });
    op('setConfig', { patch: { calendarId: 'other' } });
    expect(op('token')).toEqual({ token: null });
  });
});
