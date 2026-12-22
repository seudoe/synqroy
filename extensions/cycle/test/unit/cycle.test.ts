import { describe, expect, it } from 'vitest';
import {
  addDays,
  between,
  cleanDay,
  cycleDay,
  cycleLengths,
  endPeriod,
  isDate,
  predict,
  removePeriod,
  startPeriod,
  statsOf,
  whereIs,
  type Period,
} from '../../src/cycle.js';
import { eventsFor } from '../../src/events.js';
import { dueReminders } from '../../src/remind.js';

const p = (...starts: string[]): Period[] => starts.map((start) => ({ start }));

describe('dates', () => {
  it('knows real days from made-up ones', () => {
    expect(isDate('2026-02-28')).toBe(true);
    expect(isDate('2026-02-30')).toBe(false);
    expect(isDate('2026-2-3')).toBe(false);
    expect(isDate(20260228)).toBe(false);
  });

  it('counts days across months and years', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(between('2026-11-29', '2026-12-27')).toBe(28);
    expect(between('2026-12-27', '2026-11-29')).toBe(-28);
  });
});

describe('predicting', () => {
  it('says nothing until two periods are logged', () => {
    expect(predict([], '2026-12-22')).toBeUndefined();
    expect(predict(p('2026-12-01'), '2026-12-22')).toBeUndefined();
  });

  it('leaves out gaps that look like slips or a long break', () => {
    expect(cycleLengths(p('2026-01-01', '2026-01-09', '2026-02-05', '2026-07-01'))).toEqual([27]);
  });

  it('widens the range while few cycles are logged', () => {
    const r = predict(p('2026-10-04', '2026-11-01', '2026-11-29'), '2026-12-22');
    expect(r).toMatchObject({
      last: '2026-11-29',
      expected: '2026-12-27',
      earliest: '2026-12-24',
      latest: '2026-12-30',
      cycles: 2,
      few: true,
    });
  });

  it('uses the shortest and longest of recent cycles once there are enough', () => {
    const r = predict(p('2026-06-01', '2026-06-27', '2026-07-25', '2026-08-24'), '2026-09-01');
    expect(r).toMatchObject({ average: 28, few: false });
    expect(r?.earliest).toBe(addDays('2026-08-24', 26));
    expect(r?.latest).toBe(addDays('2026-08-24', 30));
  });

  it('gives a single day when the cycles never vary', () => {
    const r = predict(p('2026-08-01', '2026-08-29', '2026-09-26', '2026-10-24'), '2026-11-01');
    expect(r?.earliest).toBe(r?.latest);
  });

  it('only looks at the latest six cycles', () => {
    const r = predict(
      p(
        '2025-01-01',
        '2025-01-21',
        '2025-02-18',
        '2025-03-18',
        '2025-04-15',
        '2025-05-13',
        '2025-06-10',
        '2025-07-08',
      ),
      '2025-07-20',
    );
    expect(r?.cycles).toBe(6);
    expect(r?.average).toBe(28);
  });

  it('does not guess from a start that is months old', () => {
    expect(predict(p('2026-01-01', '2026-01-29'), '2026-12-22')).toBeUndefined();
  });

  it('adds a fertile window only when asked, as an estimate around the start', () => {
    const base = p('2026-10-04', '2026-11-01', '2026-11-29');
    expect(predict(base, '2026-12-22')?.window).toBeUndefined();
    expect(predict(base, '2026-12-22', true)?.window).toEqual({
      start: addDays('2026-12-24', -19),
      end: addDays('2026-12-30', -13),
    });
  });

  it('says where today stands against it', () => {
    const r = predict(p('2026-10-04', '2026-11-01', '2026-11-29'), '2026-12-22');
    if (r === undefined) throw new Error('no prediction');
    expect(whereIs(r, '2026-12-22')).toEqual({ kind: 'before', days: 2 });
    expect(whereIs(r, '2026-12-24')).toEqual({ kind: 'within' });
    expect(whereIs(r, '2026-12-30')).toEqual({ kind: 'within' });
    expect(whereIs(r, '2027-01-02')).toEqual({ kind: 'late', days: 3 });
  });
});

describe('cycle day and stats', () => {
  it('is day 1 on the day it started', () => {
    expect(cycleDay(p('2026-12-20'), '2026-12-20')).toBe(1);
    expect(cycleDay(p('2026-12-20'), '2026-12-22')).toBe(3);
    expect(cycleDay(p('2026-12-20'), '2026-12-19')).toBeUndefined();
    expect(cycleDay([], '2026-12-19')).toBeUndefined();
  });

  it('averages cycles and how long the periods last', () => {
    const periods: Period[] = [
      { start: '2026-09-01', end: '2026-09-05' },
      { start: '2026-09-29', end: '2026-10-01' },
      { start: '2026-10-27' },
    ];
    expect(statsOf(periods)).toEqual({
      periods: 3,
      cycle: 28,
      shortest: 28,
      longest: 28,
      length: 4,
    });
    expect(statsOf([])).toEqual({ periods: 0 });
  });
});

describe('editing', () => {
  const today = '2026-12-22';

  it('logs a start, in order', () => {
    const r = startPeriod(p('2026-12-01'), '2026-11-03', today);
    expect(r.ok && r.periods.map((x) => x.start)).toEqual(['2026-11-03', '2026-12-01']);
  });

  it('refuses the future, repeats and days inside a period', () => {
    expect(startPeriod([], '2026-12-23', today)).toMatchObject({ ok: false });
    expect(startPeriod(p('2026-12-01'), '2026-12-01', today)).toMatchObject({ ok: false });
    expect(
      startPeriod([{ start: '2026-12-01', end: '2026-12-05' }], '2026-12-03', today),
    ).toMatchObject({ ok: false });
    expect(startPeriod([], 'soon', today)).toMatchObject({ ok: false });
  });

  it('ends the latest period that had started', () => {
    const r = endPeriod(p('2026-11-01', '2026-12-01'), '2026-12-05', today);
    expect(r.ok && r.periods).toEqual([
      { start: '2026-11-01' },
      { start: '2026-12-01', end: '2026-12-05' },
    ]);
  });

  it('refuses an end before any start, in the future, or after too long', () => {
    expect(endPeriod(p('2026-12-10'), '2026-12-05', today)).toMatchObject({ ok: false });
    expect(endPeriod(p('2026-12-10'), '2026-12-23', today)).toMatchObject({ ok: false });
    expect(endPeriod(p('2026-11-01'), '2026-11-20', today)).toMatchObject({ ok: false });
  });

  it('removes a period', () => {
    const r = removePeriod(p('2026-11-01', '2026-12-01'), '2026-11-01');
    expect(r.ok && r.periods).toEqual(p('2026-12-01'));
    expect(removePeriod(p('2026-11-01'), '2026-11-02')).toMatchObject({ ok: false });
  });
});

describe('what a day may hold', () => {
  it('keeps only what it knows and trims the note', () => {
    expect(
      cleanDay({
        flow: 'heavy',
        mood: 'blue',
        symptoms: ['cramps', 'wings', 'cramps'],
        note: `  ${'x'.repeat(600)}  `,
        extra: 1,
      }),
    ).toEqual({ flow: 'heavy', symptoms: ['cramps'], note: 'x'.repeat(500) });
  });

  it('is nothing when it says nothing', () => {
    expect(cleanDay({ flow: 'none', symptoms: [], note: '   ' })).toBeUndefined();
    expect(cleanDay('x')).toBeUndefined();
    expect(cleanDay(null)).toBeUndefined();
  });
});

describe('the calendar', () => {
  const periods: Period[] = [
    { start: '2026-10-04', end: '2026-10-08' },
    { start: '2026-11-01' },
    { start: '2026-11-29' },
  ];

  it('marks logged days and the estimate with neutral titles', () => {
    const today = '2026-12-22';
    const events = eventsFor(periods, predict(periods, today, true), today);
    expect(events.map((e) => e.title)).toEqual([
      'Cycle days 1–5',
      'Cycle day 1',
      'Cycle day 1',
      'Cycle day 1 (expected)',
      'Cycle · window (estimate)',
    ]);
    expect(events.map((e) => `${e.title} ${e.description ?? ''}`).join(' ')).not.toMatch(
      /period|fertile|ovulat|pregnan/i,
    );
  });

  it('drops old periods and an estimate long past', () => {
    const today = '2027-08-01';
    const events = eventsFor(periods, predict(periods, '2026-12-22'), today);
    expect(events).toEqual([]);
  });
});

describe('reminders', () => {
  const r = predict(p('2026-10-04', '2026-11-01', '2026-11-29'), '2026-12-22');
  const on = { days: 2, log: true };

  it('speaks up when it is close, once', () => {
    expect(dueReminders(r, '2026-12-21', on, [])).toEqual([]);
    const soon = dueReminders(r, '2026-12-22', on, []);
    expect(soon).toHaveLength(1);
    expect(soon[0]?.text).toContain('Dec 27');
    expect(dueReminders(r, '2026-12-23', on, [soon[0]?.key ?? ''])).toEqual([]);
  });

  it('can be switched off', () => {
    expect(dueReminders(r, '2026-12-25', { days: 0, log: true }, [])).toEqual([]);
  });

  it('asks you to log it when it is late, for a few days only', () => {
    expect(dueReminders(r, '2026-12-31', on, [])[0]?.text).toContain('later than expected');
    expect(dueReminders(r, '2026-12-31', { days: 2, log: false }, [])).toEqual([]);
    expect(dueReminders(r, '2027-01-10', on, [])).toEqual([]);
  });

  it('says nothing without an estimate', () => {
    expect(dueReminders(undefined, '2026-12-22', on, [])).toEqual([]);
  });
});
