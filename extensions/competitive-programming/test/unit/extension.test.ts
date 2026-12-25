import { createMockContext, type Mock } from 'synqroy/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate } from '../../src/extension.js';
import { codeforcesKinds, URLS, type Site } from '../../src/sites.js';

const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);
const SOON = NOW + 7 * 86_400;
const iso = (s: number): string => new Date(s * 1000).toISOString();

const cf = (id: number, name: string, start = SOON): object => ({
  id,
  name,
  phase: 'BEFORE',
  startTimeSeconds: start,
  durationSeconds: 2 * HOUR,
});
const row = (code: string, name: string): string =>
  `<tr><td><time class='fixtime'>2027-01-02 21:00:00+0900</time></td>` +
  `<td><a href="/contests/${code}">${name}</a></td><td class="text-center">01:40</td></tr>`;
const atPage = (...rows: string[]): string =>
  `<div id="contest-table-upcoming"><table><tbody>${rows.join('')}</tbody></table></div>`;

/** The mock keeps each body it was given, so tests change these objects in place. */
function answers() {
  return {
    codeforces: { status: 'OK', result: [cf(1, 'Codeforces Round (Div. 2)')] },
    codechef: {
      future_contests: [
        {
          contest_code: 'START270',
          contest_name: 'Starters 270',
          contest_start_date_iso: iso(SOON),
          contest_end_date_iso: iso(SOON + 2 * HOUR),
        },
      ],
    },
    atcoder: atPage(row('abc491', 'Beginner Contest 491 &amp; friends'), row('awc1', 'Weekday')),
    leetcode: {
      data: {
        topTwoContests: [
          { title: 'Weekly Contest 533', titleSlug: 'weekly-533', startTime: SOON, duration: 5400 },
        ],
      },
    },
  };
}

let mock: Mock | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await mock?.host.dispose();
});

/** A host whose sites answer with `body`. */
function host(body: Record<Site, unknown> = answers()) {
  mock = createMockContext({
    network: {
      mocks: (Object.keys(URLS) as Site[]).map((site) => ({ url: URLS[site], body: body[site] })),
    },
  });
  const made = mock;
  activate(made.ctx);
  return {
    mock: made,
    sync: () => made.host.commands.execute('usen.competitive-programming.sync'),
    titles: () =>
      made.host.items
        .list()
        .filter((i) => i.deletedAt === undefined)
        .map((i) => i.title)
        .sort(),
  };
}

const ALL = [
  'AtCoder Beginner Contest 491 & friends',
  'CodeChef Starters 270',
  'Codeforces Round (Div. 2)',
  'LeetCode Weekly Contest 533',
];

describe('competitive programming', () => {
  it('reads the Codeforces division from the name', () => {
    expect(codeforcesKinds('Codeforces Round 1140 (Div. 3)')).toEqual(['cfDiv3']);
    expect(codeforcesKinds('Global Round (Div. 1 + Div. 2)')).toEqual(['cfDiv1', 'cfDiv2']);
    expect(codeforcesKinds('Educational Round (Rated for Div. 2)')).toEqual(['cfEducational']);
    expect(codeforcesKinds('Good Bye 2026')).toEqual(['cfOther']);
  });

  it('provides every site, locked, once, without weekday contests', async () => {
    const t = host();
    await t.sync();
    await t.sync();
    expect(t.titles()).toEqual(ALL);
    // One folder for each of the four sites.
    expect(new Set(t.mock.host.items.list().map((i) => i.directoryId)).size).toBe(4);
    expect(t.mock.host.items.list().every((i) => i.locked === true)).toBe(true);
  });

  it('gives each site its own place, inside the extension folder', async () => {
    const t = host();
    await t.sync();
    const asked = t.mock.host.rpcLog.filter((c) => c.method === 'provided.set');
    expect(asked.length).toBeGreaterThanOrEqual(4);
    expect(
      asked.every(
        (c) =>
          (c.params as { place?: string }).place ===
          (c.params as { collection: string }).collection,
      ),
    ).toBe(true);
    // The four sites' folders are inside the extension's own folder, not at the top level.
    const paths = t.mock.host.directories.list().map((d) => d.path);
    for (const site of ['Codeforces', 'CodeChef', 'AtCoder', 'LeetCode']) {
      expect(paths.some((p) => p.endsWith(`/ ${site}`) || p.endsWith(`/${site}`))).toBe(true);
    }
  });

  it('switches sites and sorts off and on', async () => {
    const t = host();
    await t.sync();
    await t.mock.host.settings.set('codechef', false);
    await t.mock.host.settings.set('cfDiv2', false);
    await t.mock.host.settings.set('atcoderWeekday', true);
    await t.sync();
    expect(t.titles()).toEqual([ALL[0], 'AtCoder Weekday', ALL[3]]);
    // The app limits how fast an extension may ask for things; a person is slower than a test.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await t.mock.host.settings.set('codechef', true);
    await t.sync();
    expect(t.titles()).toContain('CodeChef Starters 270');
  });

  it('keeps a site as it was when it breaks, and updates the rest', async () => {
    const body = answers();
    const t = host(body);
    await t.sync();
    body.codechef.future_contests = [];
    body.codeforces.result = [cf(2, 'Codeforces Round (Div. 1)')];
    await t.sync();
    expect(t.titles()).toEqual([ALL[0], ALL[1], 'Codeforces Round (Div. 1)', ALL[3]]);
  });

  it('shows the other sites when one cannot be read at all', async () => {
    const t = host({ ...answers(), atcoder: '<html>redesigned</html>' });
    await t.sync();
    expect(t.titles()).toEqual(ALL.slice(1));
  });

  it('removes a cancelled contest but keeps one that has happened, for a while', async () => {
    const later = cf(3, 'Codeforces Later (Div. 2)', SOON + 40 * 86_400);
    const body = answers();
    body.codeforces.result = [
      cf(1, 'Codeforces Round (Div. 2)'),
      later,
      cf(4, 'Codeforces Off (Div. 2)', SOON + 20 * 86_400),
    ];
    const t = host(body);
    await t.sync();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((SOON + HOUR) * 1000);
    body.codeforces.result = [later];
    await t.sync();
    expect(t.titles()).toContain('Codeforces Round (Div. 2)');
    expect(t.titles()).not.toContain('Codeforces Off (Div. 2)');
    vi.setSystemTime((SOON + 31 * 86_400) * 1000);
    await t.sync();
    expect(t.titles()).not.toContain('Codeforces Round (Div. 2)');
  });

  it('marks what you took part in, and can show only that', async () => {
    const t = host();
    await t.sync();
    const view = 'usen.competitive-programming.main';
    const send = async (message: object): Promise<void> => {
      await t.mock.host.views.send(view, message);
      await t.mock.host.idle();
    };
    await send({ type: 'participated', site: 'codeforces', id: 'cf-1', on: true });
    await send({ type: 'setting', key: 'onlyParticipated', on: true });
    expect(t.titles()).toEqual(['✓ Codeforces Round (Div. 2)']);
    const shown = t.mock.host.views.messagesTo(view).at(-1) as {
      contests: { participated: boolean }[];
    };
    expect(shown.contests.filter((c) => c.participated)).toHaveLength(1);

    await send({ type: 'source', site: 'codeforces', on: false });
    expect(t.titles()).toEqual([]);
    await send({ type: 'source', site: 'codeforces', on: true });
    await send({ type: 'setting', key: 'onlyParticipated', on: false });
    expect(t.titles()).toEqual([ALL[0], ALL[1], ALL[3], '✓ Codeforces Round (Div. 2)']);
    await send({ type: 'participated', site: 'codeforces', id: 'cf-1', on: false });
    expect(t.titles()).toEqual(ALL);
  });

  it('puts what you took part in back on the calendar every time it starts, from what your account keeps', async () => {
    const t = host();
    await t.sync();
    const view = 'usen.competitive-programming.main';
    await t.mock.host.views.send(view, {
      type: 'participated',
      site: 'codeforces',
      id: 'cf-1',
      on: true,
    });
    await t.mock.host.idle();
    expect(t.titles()).toContain('✓ Codeforces Round (Div. 2)');
    // A new computer after a sign-in has the saved choices but none of the events.
    await t.mock.ctx.api.provided.set('codeforces', [], { allowEmpty: true, place: 'codeforces' });
    expect(t.titles()).not.toContain('✓ Codeforces Round (Div. 2)');
    // The extension starts again (a new worker knows nothing it provided before).
    activate({ ...t.mock.ctx, activationReason: 'onStartupFinished' });
    await t.mock.host.idle();
    expect(t.titles()).toContain('✓ Codeforces Round (Div. 2)');
  });

  it('ticks only what you took part in, and ticks the rest again afterwards', async () => {
    const t = host();
    await t.sync();
    const tab = 'usen.competitive-programming.sources';
    const send = async (message: object): Promise<void> => {
      await t.mock.host.views.send(tab, message);
      await t.mock.host.idle();
    };
    const unticked = () =>
      t.mock.host.items.list().filter((i) => i.deletedAt === undefined && i.hidden === true).length;
    await send({ type: 'participated', site: 'codeforces', id: 'cf-1', on: true });
    await send({ type: 'setting', key: 'checkOnlyParticipated', on: true });
    expect(t.titles()).toHaveLength(4);
    expect(unticked()).toBe(3);
    await send({ type: 'setting', key: 'checkOnlyParticipated', on: false });
    expect(unticked()).toBe(0);
  });

  it('lists the source picked in the tab', async () => {
    const t = host();
    await t.sync();
    await t.mock.host.views.send('usen.competitive-programming.sources', {
      type: 'open',
      selected: 'leetcode',
    });
    await t.mock.host.idle();
    const shown = t.mock.host.views.messagesTo('usen.competitive-programming.main').at(-1);
    expect(shown).toMatchObject({ title: 'LeetCode', contests: [{ source: 'LeetCode' }] });
  });
});
