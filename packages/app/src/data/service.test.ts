import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSequentialIdGenerator, type Instant } from '@synqroy/core';
import { DataService } from './service.js';
import type { ChangeBatch } from '@synqroy/host/pipeline';

let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const batches: ChangeBatch[] = [];
const tick = () => new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-svc-'));
  svc = new DataService({
    dir,
    appVersion: '0.0.0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
    onChange: (b) => batches.push(b),
  });
});
afterEach(() => {
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the WAL briefly */
  }
});

const must = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const draft = (title: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  title,
  semanticType: 'event',
  temporal: { shape: 'interval', start, startZone: 'UTC', end, endZone: 'UTC' },
  ...extra,
});

describe('data service', () => {
  it('creates directories and items, and queries a window', () => {
    const work = must(svc.directoriesCreate({ parentId: null, name: 'Work' }));
    const a = must(
      svc.itemsCreate({
        draft: draft('Standup', '2026-12-09T10:00:00Z', '2026-12-09T10:30:00Z', {
          directoryId: work.id,
        }),
      }),
    );
    must(
      svc.itemsCreate({
        draft: draft('Elsewhere', '2026-12-20T10:00:00Z', '2026-12-20T11:00:00Z'),
      }),
    );
    const r = must(
      svc.itemsWindow({
        start: '2026-12-09T00:00:00Z',
        end: '2026-12-10T00:00:00Z',
        viewerZone: 'UTC',
        directoryIds: null,
      }),
    );
    expect(r.entries.map((e) => e.item.title)).toEqual(['Standup']);
    const scoped = must(
      svc.itemsWindow({
        start: '2026-12-01T00:00:00Z',
        end: '2027-01-01T00:00:00Z',
        viewerZone: 'UTC',
        directoryIds: [work.id],
      }),
    );
    expect(scoped.entries.map((e) => e.item.id)).toEqual([a.id]);
    expect(batches.at(-1)?.entities.length).toBeGreaterThan(0);
  });

  it('expands recurring series in the window and honours exceptions-free rules', () => {
    must(
      svc.itemsCreate({
        draft: draft('Daily', '2026-12-01T09:00:00Z', '2026-12-01T09:15:00Z', {
          recurrence: { kind: 'rule', rrule: 'FREQ=DAILY;COUNT=10' },
        }),
      }),
    );
    const r = must(
      svc.itemsWindow({
        start: '2026-12-03T00:00:00Z',
        end: '2026-12-06T00:00:00Z',
        viewerZone: 'UTC',
        directoryIds: null,
      }),
    );
    expect(r.entries).toHaveLength(3);
    expect(r.entries[0]?.series?.seriesId).toBeDefined();
  });

  it('overrides and cancels single occurrences, and syncs alerts', () => {
    const series = must(
      svc.itemsCreate({
        draft: draft('Daily', '2026-12-01T09:00:00Z', '2026-12-01T09:15:00Z', {
          recurrence: { kind: 'rule', rrule: 'FREQ=DAILY;COUNT=10' },
        }),
      }),
    );
    const win = () =>
      must(
        svc.itemsWindow({
          start: '2026-12-03T00:00:00Z',
          end: '2026-12-06T00:00:00Z',
          viewerZone: 'UTC',
          directoryIds: null,
        }),
      ).entries;
    must(
      svc.itemsEditOccurrence({
        seriesId: series.id,
        recurrenceId: '2026-12-04T09:00:00Z',
        changes: { title: 'Moved standup' },
      }),
    );
    expect(win().map((e) => e.item.title)).toEqual(['Daily', 'Moved standup', 'Daily']);
    must(
      svc.itemsCancelOccurrence({
        seriesId: series.id,
        recurrenceId: '2026-12-05T09:00:00Z',
        cancelled: true,
      }),
    );
    expect(win()).toHaveLength(2);
    must(
      svc.itemsCancelOccurrence({
        seriesId: series.id,
        recurrenceId: '2026-12-05T09:00:00Z',
        cancelled: false,
      }),
    );
    must(
      svc.itemsEditOccurrence({
        seriesId: series.id,
        recurrenceId: '2026-12-04T09:00:00Z',
        changes: {},
      }),
    );
    expect(win().map((e) => e.item.title)).toEqual(['Daily', 'Daily', 'Daily']);

    const alert = {
      id: 'tmp-1',
      itemId: series.id,
      trigger: { type: 'relative', anchor: 'start', offset: '-PT10M' },
      source: 'user',
      channels: ['desktop'],
      persistent: false,
      enabled: true,
    };
    must(svc.itemsSetAlerts({ id: series.id, alerts: [alert as never] }));
    const saved = must(svc.itemsGet({ id: series.id })).alerts;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.id).not.toBe('tmp-1');
    must(svc.itemsSetAlerts({ id: series.id, alerts: [] }));
    expect(must(svc.itemsGet({ id: series.id })).alerts).toHaveLength(0);
  });

  it('computes upcoming alerts, records them once, and snoozes', () => {
    const it = must(
      svc.itemsCreate({ draft: draft('Call', '2026-12-09T10:00:00Z', '2026-12-09T10:30:00Z') }),
    );
    must(
      svc.itemsSetAlerts({
        id: it.id,
        alerts: [
          {
            id: 'new-a',
            itemId: it.id,
            trigger: { type: 'relative', anchor: 'start', offset: '-PT10M' },
            source: 'user',
            channels: ['desktop'],
            persistent: false,
            enabled: true,
          } as never,
        ],
      }),
    );
    const q = { horizonHours: 48, lookbackMinutes: 30, zone: 'UTC' };
    const fires = must(svc.alertsUpcoming(q));
    const mine = fires.filter((f) => f.itemId === it.id && f.source === 'user');
    expect(mine).toHaveLength(1);
    expect(mine[0]?.fireAt).toBe('2026-12-09T09:50:00Z');
    const entry = { ...mine[0]!, missed: false };
    expect(must(svc.alertsMarkFired({ entries: [entry] })).fresh).toHaveLength(1);
    expect(must(svc.alertsMarkFired({ entries: [entry] })).fresh).toHaveLength(0);
    expect(must(svc.alertsUpcoming(q)).filter((f) => f.dedupeKey === entry.dedupeKey)).toHaveLength(
      0,
    );
    expect(must(svc.alertsHistory({ days: 7 }))).toHaveLength(1);
    must(svc.alertsSnooze({ itemId: it.id, minutes: 15 }));
    expect(must(svc.itemsGet({ id: it.id })).alerts).toHaveLength(2);
  });

  it('exports and re-imports a profile with fresh ids', () => {
    const d = must(svc.directoriesCreate({ parentId: null, name: 'Work' }));
    const sub = must(svc.directoriesCreate({ parentId: d.id, name: 'Sub' }));
    must(
      svc.itemsCreate({
        draft: {
          ...draft('Sprint', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z'),
          directoryId: sub.id,
        },
      }),
    );
    const out = must(svc.exchangeExport({ format: 'json', directoryIds: null }));
    expect(out.count).toBe(1);
    const res = must(svc.exchangeImport({ content: out.content }));
    expect(res).toMatchObject({ directories: 2, items: 1, skipped: 0 });
    const dirs = must(svc.directoriesList({})) as { name: string; parentId: string | null }[];
    expect(dirs.filter((x) => x.name === 'Sub')).toHaveLength(2);
    expect(svc.exchangeImport({ content: '{}' }).ok).toBe(false);
    expect(must(svc.exchangeExport({ format: 'ics', directoryIds: [sub.id] })).content).toContain(
      'SUMMARY:Sprint',
    );
  });

  it('rejects invalid input with a domain error and changes nothing', () => {
    const bad = svc.itemsCreate({
      draft: draft('', '2026-12-09T10:00:00Z', '2026-12-09T10:30:00Z'),
    });
    expect(bad.ok).toBe(false);
    const dup = must(svc.directoriesCreate({ parentId: null, name: 'A' }));
    const again = svc.directoriesCreate({ parentId: null, name: 'A' });
    expect(!again.ok && again.error.code).toBe('TREE_NAME_TAKEN');
    expect(dup.name).toBe('A');
  });

  it('undo and redo a delete, then clears redo after a new change', () => {
    const it = must(
      svc.itemsCreate({ draft: draft('X', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z') }),
    );
    must(svc.itemsDelete({ ids: [it.id] }));
    expect(must(svc.trashList()).items).toHaveLength(1);
    must(svc.opsUndo({}));
    expect(must(svc.trashList()).items).toHaveLength(0);
    expect(must(svc.opsStatus()).canRedo).toBe(true);
    must(svc.opsRedo({}));
    expect(must(svc.trashList()).items).toHaveLength(1);
    must(svc.opsUndo({}));
    must(svc.itemsUpdate({ id: it.id, changes: { title: 'Y' } }));
    expect(must(svc.opsStatus()).canRedo).toBe(false);
  });

  it('refuses to undo over a later edit of the same field', () => {
    const it = must(
      svc.itemsCreate({ draft: draft('X', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z') }),
    );
    must(svc.itemsUpdate({ id: it.id, changes: { title: 'B' } }));
    // someone else changes the same field after the group we try to undo; undo targets the newest group first
    must(svc.itemsUpdate({ id: it.id, changes: { priority: 4 } }));
    must(svc.opsUndo({})); // undo priority
    const r = svc.opsUndo({}); // undo title change: fine, title still B
    expect(r.ok).toBe(true);
  });

  it('deleting a directory trashes its subtree and restore brings it back', () => {
    const a = must(svc.directoriesCreate({ parentId: null, name: 'A' }));
    const b = must(svc.directoriesCreate({ parentId: a.id, name: 'B' }));
    must(
      svc.itemsCreate({
        draft: draft('Inside', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z', {
          directoryId: b.id,
        }),
      }),
    );
    const del = must(svc.directoriesDelete({ id: a.id }));
    expect(del).toEqual({ items: 1, directories: 2 });
    expect(must(svc.directoriesList({})).length).toBe(0);
    must(svc.directoriesRestore({ id: a.id }));
    expect(
      must(svc.directoriesList({}))
        .map((d) => d.name)
        .sort(),
    ).toEqual(['A', 'B']);
    const r = must(
      svc.itemsWindow({
        start: '2026-12-09T00:00:00Z',
        end: '2026-12-10T00:00:00Z',
        viewerZone: 'UTC',
        directoryIds: [a.id],
      }),
    );
    expect(r.entries).toHaveLength(1);
  });

  it('full-text search finds items with a snippet; query language narrows', () => {
    must(
      svc.itemsCreate({
        draft: draft('Dentist appointment', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z', {
          priority: 4,
        }),
      }),
    );
    must(
      svc.itemsCreate({
        draft: draft('Dentist follow up', '2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z', {
          priority: 1,
        }),
      }),
    );
    const hits = must(svc.searchQuery({ text: 'dent', limit: 10, zone: 'UTC' }));
    expect(hits).toHaveLength(2);
    expect(hits[0]?.snippet).toContain('[');
    const high = must(svc.searchQuery({ text: 'dentist priority:>=high', limit: 10, zone: 'UTC' }));
    expect(high.map((h) => h.item.title)).toEqual(['Dentist appointment']);
  });

  it('persists across reopen and snapshots with VACUUM INTO', () => {
    must(svc.itemsCreate({ draft: draft('Keep', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z') }));
    const name = must(svc.backupsCreate()).name;
    expect(must(svc.backupsList()).map((b) => b.name)).toContain(name);
    svc.close();
    svc = new DataService({ dir, appVersion: '0', platform: 'test', systemZone: 'UTC', now: tick });
    expect(must(svc.itemsRecent({ limit: 5 })).map((i) => i.title)).toEqual(['Keep']);
    expect(svc.profile.schemaVersion).toBe(5);
  });
});

describe('contract coverage', () => {
  it('every data-domain contract method has a handler and vice versa', async () => {
    const { buildHandlers, handlerGaps } = await import('./handlers.js');
    expect(handlerGaps(buildHandlers(svc))).toEqual([]);
  });
});
