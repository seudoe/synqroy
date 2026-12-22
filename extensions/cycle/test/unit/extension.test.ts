import { createMockContext, type Mock } from 'synqroy/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate, type Message, type Snapshot } from '../../src/extension.js';

const VIEW = 'usen.cycle.main';
const TAB = 'usen.cycle.tabs';

let mock: Mock | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await mock?.host.dispose();
});

function host(today = '2026-12-22', settings: Record<string, unknown> = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${today}T12:00:00Z`));
  mock = createMockContext({ settings });
  const made = mock;
  activate(made.ctx);
  const send = async (message: object): Promise<void> => {
    await made.host.views.send(VIEW, message);
    await made.host.idle();
  };
  const last = (viewId = VIEW) =>
    made.host.views
      .messagesTo(viewId)
      .filter((m) => (m as Message).kind !== 'note')
      .at(-1) as (Message & Snapshot) | undefined;
  const note = () =>
    made.host.views
      .messagesTo(VIEW)
      .filter((m) => (m as Message).kind === 'note')
      .at(-1) as { ok: boolean; text: string } | undefined;
  const live = () => made.host.items.list().filter((i) => i.deletedAt === undefined);
  const titles = () =>
    live()
      .map((i) => i.title)
      .sort();
  const log = async (...dates: string[]) => {
    for (const date of dates) await send({ type: 'start', date });
  };
  return { mock: made, send, last, note, live, titles, log };
}

describe('cycle', () => {
  it('starts empty, with nothing on the calendar', async () => {
    const t = host();
    await t.send({ type: 'load' });
    expect(t.last()).toMatchObject({ kind: 'main', today: '2026-12-22', periods: [], open: false });
    expect(t.last()?.prediction).toBeUndefined();
    expect(t.last(TAB)).toMatchObject({ kind: 'side' });
    expect(t.live()).toHaveLength(0);
  });

  it('estimates the next cycle after two periods, and puts it on the calendar, locked', async () => {
    const t = host();
    await t.log('2026-10-04', '2026-11-01', '2026-11-29');
    expect(t.last()).toMatchObject({
      day: 24,
      open: false,
      prediction: { expected: '2026-12-27', earliest: '2026-12-24', latest: '2026-12-30' },
      where: { kind: 'before', days: 2 },
    });
    expect(t.titles()).toEqual([
      'Cycle day 1',
      'Cycle day 1',
      'Cycle day 1',
      'Cycle day 1 (expected)',
    ]);
    expect(t.live().every((i) => i.locked === true)).toBe(true);
  });

  it('refuses a start in the future and says why', async () => {
    const t = host();
    await t.send({ type: 'start', date: '2026-12-23' });
    expect(t.note()).toMatchObject({ ok: false, text: 'A period cannot start in the future.' });
    expect(t.live()).toHaveLength(0);
  });

  it('logs when it ended, and takes a period off again', async () => {
    const t = host();
    await t.log('2026-12-18');
    await t.send({ type: 'end', date: '2026-12-22' });
    expect(t.last()?.periods).toEqual([{ start: '2026-12-18', end: '2026-12-22' }]);
    expect(t.last()?.open).toBe(false);
    expect(t.titles()).toEqual(['Cycle days 1–5']);
    await t.send({ type: 'remove', start: '2026-12-18' });
    expect(t.last()?.periods).toEqual([]);
    expect(t.live()).toHaveLength(0);
  });

  it('keeps symptoms, mood and notes off the calendar', async () => {
    const t = host();
    await t.log('2026-12-20');
    await t.send({
      type: 'day',
      date: '2026-12-21',
      log: { flow: 'heavy', mood: 'low', symptoms: ['cramps'], note: 'secret words' },
    });
    expect(t.last()?.days['2026-12-21']).toEqual({
      flow: 'heavy',
      mood: 'low',
      symptoms: ['cramps'],
      note: 'secret words',
    });
    expect(JSON.stringify(t.mock.host.items.list())).not.toContain('secret words');
    await t.send({ type: 'day', date: '2026-12-21', log: {} });
    expect(t.last()?.days['2026-12-21']).toBeUndefined();
  });

  it('refuses to log a day that has not come', async () => {
    const t = host();
    await t.send({ type: 'day', date: '2026-12-25', log: { flow: 'light' } });
    expect(t.note()?.ok).toBe(false);
  });

  it('can keep everything off the calendar', async () => {
    const t = host('2026-12-22', { calendar: false });
    await t.log('2026-10-04', '2026-11-01', '2026-11-29');
    expect(t.live()).toHaveLength(0);
    expect(t.last()?.prediction).toBeDefined();
  });

  it('estimates a window only when asked', async () => {
    const t = host('2026-12-22', { fertile: true });
    await t.log('2026-10-04', '2026-11-01', '2026-11-29');
    expect(t.titles()).toContain('Cycle · window (estimate)');
  });

  it('logs today from the command', async () => {
    const t = host();
    await t.mock.host.commands.execute('usen.cycle.start');
    await t.mock.host.idle();
    expect(t.last()?.periods).toEqual([{ start: '2026-12-22' }]);
  });

  it('tells you once when the next cycle is close', async () => {
    const t = host();
    await t.log('2026-10-04', '2026-11-01', '2026-11-29');
    await t.mock.host.scheduler.runJob('check');
    await t.mock.host.scheduler.runJob('check');
    const said = t.mock.host.messages.filter((m) => m.text.includes('expected around'));
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain('Dec 27');
  });

  it('asks you to log it when it is late', async () => {
    const t = host('2027-01-02');
    await t.log('2026-10-04', '2026-11-01', '2026-11-29');
    await t.mock.host.scheduler.runJob('check');
    expect(t.mock.host.messages.at(-1)?.text).toContain('later than expected');
  });
});
