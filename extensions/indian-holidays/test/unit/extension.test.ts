import { readFileSync } from 'node:fs';
import { time } from 'synqroy/sdk';
import { createMockContext, type Mock } from 'synqroy/test';
import { afterEach, describe, expect, it } from 'vitest';
import { activate } from '../../src/extension.js';
import { HOLIDAYS, NATIONWIDE_COUNT, select, type Filters } from '../../src/filter.js';

const TAB = 'synqroy.indian-holidays.filters';
const PAGE = 'synqroy.indian-holidays.main';

/** The manifest of version 1 had a folder of its own and made ordinary events in it. */
function version1Manifest(): Record<string, unknown> {
  const now = JSON.parse(readFileSync('manifest.json', 'utf8')) as {
    capabilities: { required: string[] };
    contributes: object;
  };
  return {
    ...now,
    capabilities: { required: [...now.capabilities.required, 'items.create'] },
    contributes: { ...now.contributes, mount: { displayName: 'Indian holidays' } },
  };
}

let mock: Mock | undefined;
afterEach(async () => {
  await mock?.host.dispose();
  mock = undefined;
});

async function start(setup?: (m: Mock) => Promise<void>, version1 = false) {
  mock = createMockContext(version1 ? { manifest: version1Manifest() } : {});
  const m = mock;
  await setup?.(m);
  activate(m.ctx);
  await m.host.idle();
  const live = () => m.host.items.list().filter((i) => i.deletedAt === undefined);
  const asked = () => m.host.rpcLog.filter((c) => c.method === 'provided.set');
  const filters = async (next: Partial<Filters>): Promise<void> => {
    await m.host.views.send(TAB, {
      type: 'filters',
      filters: { nationwide: true, states: [], primary: [], types: [], ...next },
    });
    await m.host.idle();
  };
  return { m, live, asked, filters };
}

describe('indian holidays', () => {
  it('puts the nationwide holidays on the calendar when it starts', async () => {
    const t = await start();
    expect(t.live()).toHaveLength(NATIONWIDE_COUNT);
    expect(t.live().every((i) => i.temporal.shape === 'calendar_period')).toBe(true);
    expect(t.asked()[0]?.params).toMatchObject({ collection: 'india', place: 'indian-holidays' });
  });

  it('follows the filters, and asks the app nothing when nothing changed', async () => {
    const t = await start();
    const before = t.asked().length;
    await t.filters({ states: ['KL', 'GA'] });
    expect(t.live()).toHaveLength(
      select({ nationwide: true, states: ['KL', 'GA'], primary: [], types: [] }).length,
    );
    expect(t.asked().length).toBe(before + 1);
    await t.filters({ states: ['KL', 'GA'] });
    expect(t.asked().length).toBe(before + 1);
    await t.filters({ states: ['KL', 'GA'], primary: ['Gazetted Holiday'] });
    expect(t.live().every((i) => i.tags.includes('gazetted-holiday'))).toBe(true);
  });

  it('can be filtered down to nothing, and reset back', async () => {
    const t = await start();
    await t.filters({ nationwide: false });
    expect(t.live()).toHaveLength(0);
    await t.m.host.views.send(TAB, { type: 'reset' });
    await t.m.host.idle();
    expect(t.live()).toHaveLength(NATIONWIDE_COUNT);
  });

  it('ticking several boxes in a row rewrites the calendar once', async () => {
    const t = await start();
    const before = t.asked().length;
    await Promise.all(
      ['KL', 'GA', 'DL', 'MH'].map((_, i, all) =>
        t.m.host.views.send(TAB, {
          type: 'filters',
          filters: { nationwide: true, states: all.slice(0, i + 1), primary: [], types: [] },
        }),
      ),
    );
    await t.m.host.idle();
    expect(t.asked().length - before).toBeLessThanOrEqual(2);
    expect(t.live()).toHaveLength(
      select({ nationwide: true, states: ['KL', 'GA', 'DL', 'MH'], primary: [], types: [] }).length,
    );
  });

  it('keeps the choice, and ignores values it does not know', async () => {
    const t = await start();
    await t.filters({ states: ['KL', 'ZZ'] });
    expect(await t.m.ctx.api.storage.local.get('filters')).toEqual({
      nationwide: true,
      states: ['KL'],
      primary: [],
      types: [],
    });
  });

  it('shows the filters, the count and what is coming up in both views', async () => {
    const t = await start();
    await t.m.host.views.send(TAB, { type: 'load' });
    await t.m.host.idle();
    const tab = t.m.host.views.messagesTo(TAB).at(-1) as {
      kind: string;
      matched: number;
      total: number;
      options: { states: unknown[]; primary: unknown[]; types: unknown[] };
    };
    expect(tab).toMatchObject({ kind: 'tab', matched: NATIONWIDE_COUNT, total: HOLIDAYS.length });
    expect(tab.options.states).toHaveLength(36);
    const page = t.m.host.views.messagesTo(PAGE).at(-1) as { kind: string; rows: unknown[] };
    expect(page.kind).toBe('page');
    expect(page.rows).toHaveLength(NATIONWIDE_COUNT);
  });

  it('opens the page from a command and from the tab', async () => {
    const t = await start();
    await t.m.host.commands.execute('synqroy.indian-holidays.open');
    await t.m.host.views.send(TAB, { type: 'open' });
    await t.m.host.idle();
    expect(t.m.host.rpcLog.filter((c) => c.method === 'views.reveal').length).toBe(2);
  });

  it('puts the holidays back on "Update now"', async () => {
    const t = await start();
    const before = t.asked().length;
    await t.m.host.commands.execute('synqroy.indian-holidays.sync');
    expect(t.asked().length).toBe(before + 1);
  });

  it('removes the ordinary events version 1 made, once', async () => {
    const t = await start(async (m) => {
      const old = await m.ctx.api.items.create({
        title: 'Old copy of Republic Day',
        temporal: time.allDay('2027-01-26'),
        managed: true,
      });
      await m.ctx.api.storage.local.set('holidays', { a: { id: old.id, hash: 'x' } });
    }, true);
    expect(t.live().some((i) => i.title === 'Old copy of Republic Day')).toBe(false);
    expect(await t.m.ctx.api.storage.local.get('holidays')).toBeNull();
  });
});
