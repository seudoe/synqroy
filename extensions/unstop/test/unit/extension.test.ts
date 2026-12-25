import { createMockContext, type Mock } from 'synqroy/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate, type Message } from '../../src/extension.js';

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const iso = (s: number): string => new Date(s * 1000).toISOString();
const VIEW = 'usen.unstop.main';

const listing = (id: number, title: string, closes: number): object => ({
  id,
  title,
  seo_url: `https://unstop.com/hackathons/x-${String(id)}`,
  region: 'online',
  organisation: { name: 'Club' },
  regnRequirements: { start_regn_dt: iso(NOW - DAY), end_regn_dt: iso(closes), max_team_size: 3 },
});

const round = (id: number, title: string, start: number, end: number, hidden = 0): object => ({
  is_hidden: hidden,
  is_inactive: 0,
  details: [{ id, title, start_date: iso(start), end_date: iso(end) }],
});

/** The mock keeps each body it was given, so tests change these objects in place. */
function answers(closes = NOW + 10 * DAY) {
  return {
    list: {
      data: { data: [listing(1, 'Alpha Hack', closes), listing(2, 'Beta Hack', closes)], total: 2 },
    },
    one: {
      data: {
        competition: {
          title: 'Alpha Hack',
          regnRequirements: { end_regn_dt: iso(closes) },
          rounds: [
            round(10, 'Screening', NOW, closes, 1),
            // Runs until registration closes, so it is not a second event.
            round(11, 'Shortlisting', NOW, closes),
            round(12, 'Finale', NOW + 30 * DAY, NOW + 30 * DAY + 5 * 3600),
            round(13, 'Judging', NOW + 40 * DAY, NOW + 50 * DAY),
          ],
          datesToshow: [{ id: 20, title: 'Results', important_date: iso(NOW + 60 * DAY) }],
          details:
            '<p>Build <b>things</b> &amp; win.</p><ul><li>Teams of 3</li></ul><script>alert(1)</script>',
          paid: 0,
          prizes: [{ rank: '1st Place', cash: 50000, currencyCode: 'INR', others: 'Goodies' }],
          filters: [
            { name: 'Undergraduate', type: 'eligible' },
            { name: 'Other', type: 'domain' },
          ],
          skills: [{ skill_name: 'Python' }],
        },
      },
    },
  };
}

let mock: Mock | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await mock?.host.dispose();
});

function host(body = answers(), extra: { url: string; status?: number; body?: unknown }[] = []) {
  mock = createMockContext({
    network: {
      mocks: [
        ...extra,
        { url: 'https://unstop.com/api/public/opportunity/search-result*', body: body.list },
        { url: 'https://unstop.com/api/public/competition/1', body: body.one },
      ],
    },
  });
  const made = mock;
  activate(made.ctx);
  const send = async (message: object): Promise<void> => {
    await made.host.views.send(VIEW, message);
    await made.host.idle();
  };
  const last = (kind: Message['kind']) =>
    made.host.views
      .messagesTo(VIEW)
      .filter((m) => (m as Message).kind === kind)
      .at(-1) as Message | undefined;
  const live = () => made.host.items.list().filter((i) => i.deletedAt === undefined);
  const titles = () =>
    live()
      .map((i) => i.title)
      .sort();
  const search = (kind = 'hackathons', over: object = {}) =>
    send({
      type: 'search',
      seq: 1,
      kind,
      text: '',
      openOnly: true,
      where: 'any',
      page: 1,
      ...over,
    });
  return { mock: made, send, last, live, titles, search };
}

describe('unstop', () => {
  it('puts nothing on the calendar until you join something', async () => {
    const t = host();
    await t.send({ type: 'load' });
    await t.search();
    expect(t.live()).toHaveLength(0);
    expect(t.mock.host.items.list()).toHaveLength(0);
    expect(t.last('results')).toMatchObject({
      seq: 1,
      total: 2,
      rows: [{ title: 'Alpha Hack', joined: false }, { title: 'Beta Hack' }],
    });
    expect(t.last('init')).toMatchObject({
      tabs: [{ kind: 'hackathons', on: true }, {}, {}, { kind: 'jobs' }],
      mine: [],
    });
  });

  it('adds the registration deadline and each round, locked, when you join', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    expect(t.titles()).toEqual([
      'Finale: Alpha Hack',
      'Judging ends: Alpha Hack',
      'Registration closes: Alpha Hack',
      'Results: Alpha Hack',
    ]);
    expect(t.live().every((i) => i.locked === true)).toBe(true);
    expect(t.last('init')).toMatchObject({ mine: [{ id: 1, joined: true }] });
    // Joining twice changes nothing.
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    expect(t.live()).toHaveLength(4);
  });

  it('takes them off again when you leave', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: false });
    expect(t.live()).toHaveLength(0);
    expect(t.last('init')).toMatchObject({ mine: [] });
  });

  it('only joins what a search showed', async () => {
    const t = host();
    await t.send({ type: 'join', kind: 'hackathons', id: 99, on: true });
    expect(t.mock.host.items.list()).toHaveLength(0);
  });

  it('moves the dates when Unstop moves them, and keeps the same events', async () => {
    const body = answers();
    const t = host(body);
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    const before = t
      .live()
      .map((i) => i.id)
      .sort();
    const closes = NOW + 12 * DAY;
    body.one.data.competition.regnRequirements.end_regn_dt = iso(closes);
    // Unstop moves the round that runs until registration closes along with it.
    const shortlisting = body.one.data.competition.rounds[1] as { details: { end_date: string }[] };
    shortlisting.details[0] = { ...shortlisting.details[0], end_date: iso(closes) };
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    expect(
      t
        .live()
        .map((i) => i.id)
        .sort(),
    ).toEqual(before);
    const reg = t.live().find((i) => i.title.startsWith('Registration closes'));
    expect(JSON.stringify(reg?.temporal)).toContain(iso(closes).slice(0, 19));
    expect(t.mock.host.messages.at(-1)?.text).toContain('1 changed');
  });

  it('reports no change when nothing moved', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    expect(t.mock.host.messages.at(-1)?.text).toContain('No dates changed');
  });

  it('keeps an item as it was when its page cannot be read, and says so', async () => {
    const body = answers();
    const t = host(body);
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    const before = t.titles();
    // Unstop answers, but not with an opportunity.
    (body.one as { data: object }).data = {};
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    expect(t.titles()).toEqual(before);
    expect(t.mock.host.messages.at(-1)?.text).toContain('Could not read 1');
  });

  it('joins with just the deadline when the rounds cannot be read, then fills the rest', async () => {
    const body = answers();
    mock = createMockContext({
      network: {
        mocks: [
          { url: 'https://unstop.com/api/public/opportunity/search-result*', body: body.list },
          { url: 'https://unstop.com/api/public/competition/1', status: 500, body: {} },
        ],
      },
    });
    activate(mock.ctx);
    const send = async (m: object): Promise<void> => {
      await mock?.host.views.send(VIEW, m);
      await mock?.host.idle();
    };
    await send({
      type: 'search',
      seq: 1,
      kind: 'hackathons',
      text: '',
      openOnly: true,
      where: 'any',
      page: 1,
    });
    await send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    expect(mock.host.items.list().map((i) => i.title)).toEqual(['Registration closes: Alpha Hack']);
    await mock.host.commands.execute('usen.unstop.sync');
    await mock.host.idle();
    expect(mock.host.messages.at(-1)?.text).toContain('Could not read 1');
  });

  it('gives each item you join its own folder, and takes it away when you leave', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.send({ type: 'join', kind: 'hackathons', id: 2, on: true });
    const items = (): { title: string; directoryId: string | null }[] => t.mock.host.items.list();
    const of = (name: string): Set<string | null> =>
      new Set(
        items()
          .filter((i) => i.title.endsWith(name))
          .map((i) => i.directoryId),
      );
    // Each item's events share one folder, and the two items do not share it.
    expect(of('Alpha Hack').size).toBe(1);
    expect(of('Beta Hack').size).toBe(1);
    expect([...of('Alpha Hack')][0]).not.toBe([...of('Beta Hack')][0]);
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: false });
    expect(t.titles().length).toBeGreaterThan(0);
    expect(t.titles().every((x) => x.endsWith('Beta Hack'))).toBe(true);
  });

  it('puts what you joined back on the calendar every time it starts, from what your account keeps', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    const before = t.titles();
    expect(before.length).toBeGreaterThan(0);
    // A new computer after a sign-in has the saved list but none of the events.
    const api = t.mock.ctx.api;
    await api.provided.set('hackathons-1', [], { allowEmpty: true });
    expect(t.titles()).toEqual([]);
    // The extension starts again (a new worker knows nothing it provided before).
    activate({ ...t.mock.ctx, activationReason: 'onStartupFinished' });
    await t.mock.host.idle();
    expect(t.titles()).toEqual(before);
  });

  it('names each folder after its kind first, then the item', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.search('jobs');
    await t.send({ type: 'join', kind: 'jobs', id: 2, on: true });
    const paths = t.mock.host.directories.list().map((d) => d.path);
    expect(paths.some((x) => x.endsWith('/Hackathon · Alpha Hack'))).toBe(true);
    expect(paths.some((x) => x.endsWith('/Job · Beta Hack'))).toBe(true);
    const asked = t.mock.host.rpcLog.filter((c) => c.method === 'provided.set');
    expect(asked.every((c) => (c.params as { folderColor?: string }).folderColor === 'auto')).toBe(
      true,
    );
  });

  it('can switch a kind off and on again', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.search('jobs');
    await t.send({ type: 'join', kind: 'jobs', id: 2, on: true });
    expect(new Set(t.mock.host.items.list().map((i) => i.directoryId)).size).toBe(2);
    await t.send({ type: 'setting', key: 'jobs', on: false });
    expect(t.titles().some((x) => x.endsWith('Beta Hack'))).toBe(false);
    expect(t.titles().some((x) => x.endsWith('Alpha Hack'))).toBe(true);
    expect(t.last('init')).toMatchObject({ tabs: [{}, {}, {}, { kind: 'jobs', on: false }] });
    await t.send({ type: 'setting', key: 'jobs', on: true });
    expect(t.titles().some((x) => x.endsWith('Beta Hack'))).toBe(true);
  });

  it('tells you once when a registration is about to close', async () => {
    const t = host(answers(NOW + 6 * 3600));
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    const popups = (): number =>
      t.mock.host.messages.filter((m) => m.text.includes('closing soon')).length;
    expect(popups()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    expect(popups()).toBe(1);
  });

  it('stays quiet when reminders are off', async () => {
    const t = host(answers(NOW + 6 * 3600));
    await t.mock.host.settings.set('remindDays', 0);
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    await t.mock.host.commands.execute('usen.unstop.sync');
    await t.mock.host.idle();
    expect(t.mock.host.messages.some((m) => m.text.includes('closing soon'))).toBe(false);
  });

  it('answers a search that fails with the same number, so the page can ignore old ones', async () => {
    const t = host(answers(), [
      { url: 'https://unstop.com/api/public/opportunity/search-result*', status: 503, body: {} },
    ]);
    await t.search('hackathons', { seq: 7 });
    expect(t.last('failed')).toMatchObject({ seq: 7 });
  });

  it('ignores what the page sends that makes no sense', async () => {
    const t = host();
    await t.send({ type: 'search', seq: 3, kind: 'cats', text: 5, where: 'moon', page: 1 });
    expect(t.last('failed')).toMatchObject({ seq: 3 });
    await t.search('hackathons', { text: 5, where: 'moon', page: 'x', openOnly: 'yes' });
    expect(t.last('results')).toMatchObject({ page: 'x' });
    await t.send({ type: 'join', kind: 'cats', id: 1, on: true });
    await t.send({ type: 'setting', key: 'cats', on: false });
    await t.send({ type: 'nonsense' });
    expect(t.mock.host.items.list()).toHaveLength(0);
    const url = new URL(t.mock.host.network.requests.at(-1)?.url ?? '');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ page: '1', oppstatus: 'open' });
    expect(url.searchParams.has('region')).toBe(false);
    expect(url.searchParams.has('searchTerm')).toBe(false);
  });

  it('keeps one set of events when "I\'m participating" is pressed twice quickly', async () => {
    const t = host();
    await t.search();
    await Promise.all([
      t.send({ type: 'join', kind: 'hackathons', id: 1, on: true }),
      t.send({ type: 'join', kind: 'hackathons', id: 1, on: true }),
    ]);
    expect(t.titles()).toHaveLength(4);
    expect(t.last('init')).toMatchObject({ mine: [{ id: 1 }] });
    expect((t.last('init') as unknown as { mine: unknown[] }).mine).toHaveLength(1);
  });

  it('opens an item on Unstop in the browser, from the address it stored', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'visit', kind: 'hackathons', id: 1 });
    expect(t.mock.host.opened).toEqual(['https://unstop.com/hackathons/x-1']);
    // A page cannot name an item it was not shown, or a kind that does not exist.
    await t.send({ type: 'visit', kind: 'hackathons', id: 999 });
    await t.send({ type: 'visit', kind: 'cats' as 'jobs', id: 1 });
    expect(t.mock.host.opened).toHaveLength(1);
  });

  it('sends the whole page for one item: the events joining adds, prizes, who can take part', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'about', seq: 7, kind: 'hackathons', id: 1 });
    const about = t.last('about') as Extract<Message, { kind: 'about' }>;
    expect(about.seq).toBe(7);
    expect(about.row).toMatchObject({ id: 1, joined: false });
    // Registration, Finale, Judging ends, Results; the round that runs until closing is not repeated.
    expect(about.events.map((e) => e.title)).toEqual([
      'Registration closes: Alpha Hack',
      'Finale: Alpha Hack',
      'Judging ends: Alpha Hack',
      'Results: Alpha Hack',
    ]);
    expect(about.more).toMatchObject({
      prizes: [{ rank: '1st Place', what: 'INR 50,000 + Goodies' }],
      eligible: ['Undergraduate'],
      skills: ['Python'],
      entryFee: false,
    });
    // Text only: tags are gone, entities are decoded, scripts are dropped.
    expect(about.more.about).toBe('Build things & win.\n\n• Teams of 3');
    // Nothing is on the calendar until you join.
    expect(t.titles()).toEqual([]);
    // An item the page was never shown, or a kind that does not exist, gets nothing.
    await t.send({ type: 'about', seq: 8, kind: 'hackathons', id: 999 });
    await t.send({ type: 'about', seq: 9, kind: 'cats' as 'jobs', id: 1 });
    expect(t.last('about')).toBe(about);
  });

  it('says what could not be read about an item', async () => {
    const body = answers();
    const t = host(body);
    await t.search();
    body.one.data = {} as never;
    await t.send({ type: 'about', seq: 3, kind: 'hackathons', id: 1 });
    expect(t.last('aboutFailed')).toMatchObject({ seq: 3 });
  });

  it('tells the calendar own Details panel what the item adds', async () => {
    const t = host();
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    const description = t.live()[0]?.description ?? '';
    expect(description).toContain('Hackathon · Club');
    expect(description).toContain('4 events from this hackathon on your calendar');
    expect(description).toContain('Finale');
  });

  it('notices events you moved to the Trash and brings them back on request', async () => {
    const t = host();
    const tab = 'usen.unstop.tabs';
    const side = () => t.mock.host.views.messagesTo(tab).at(-1) as Message | undefined;
    const tell = async (message: object): Promise<void> => {
      await t.mock.host.views.send(tab, message);
      await t.mock.host.idle();
    };
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    const before = t.live().length;
    await tell({ type: 'check' });
    expect(side()).toMatchObject({ kind: 'side', trashed: 0 });

    const gone = t.live().slice(0, 2);
    for (const item of gone) await t.mock.host.items.delete(item.id);
    expect(t.live()).toHaveLength(before - 2);
    // Nothing brings them back by itself: what you deleted stays deleted.
    await t.send({ type: 'refresh' });
    expect(t.live()).toHaveLength(before - 2);
    await tell({ type: 'check' });
    expect(side()).toMatchObject({ trashed: 2 });

    await tell({ type: 'restore' });
    expect(t.live()).toHaveLength(before);
    expect(side()).toMatchObject({ trashed: 0 });
    await tell({ type: 'check' });
    expect(side()).toMatchObject({ trashed: 0 });
  });

  it('counts what you joined in the left-bar tab, and opens the page on a kind from it', async () => {
    const t = host();
    const tab = 'usen.unstop.tabs';
    const side = () => t.mock.host.views.messagesTo(tab).at(-1) as Message | undefined;
    await t.mock.host.views.send(tab, { type: 'load' });
    await t.mock.host.idle();
    expect(side()).toMatchObject({
      kind: 'side',
      joined: 0,
      tabs: [{ kind: 'hackathons', on: true, joined: 0 }, {}, {}, { kind: 'jobs' }],
    });
    await t.search();
    await t.send({ type: 'join', kind: 'hackathons', id: 1, on: true });
    expect(side()).toMatchObject({
      joined: 1,
      tabs: [{ kind: 'hackathons', joined: 1 }, { joined: 0 }, { joined: 0 }, { joined: 0 }],
    });
    await t.mock.host.views.send(tab, { type: 'open', tab: 'joined' });
    await t.mock.host.idle();
    expect(t.last('show')).toMatchObject({ tab: 'joined' });
    await t.mock.host.views.send(tab, { type: 'open', tab: 'jobs' });
    await t.mock.host.idle();
    expect(t.last('show')).toMatchObject({ tab: 'jobs' });
    await t.mock.host.views.send(tab, { type: 'open', tab: 'cats' });
    await t.mock.host.idle();
    expect(t.last('show')).toMatchObject({ tab: 'jobs' });
  });

  it('opens its page from the command', async () => {
    const t = host();
    await t.mock.host.commands.execute('usen.unstop.open');
    await t.mock.host.idle();
    expect(t.last('init')).toBeDefined();
  });
});
