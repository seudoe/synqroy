/**
 * Programming contests as provided events: only this extension can change them. Each site is its
 * own collection, so one site being down leaves the others, and its own events, as they were.
 */
import {
  isSynqroyError,
  time,
  withRetry,
  type ExtensionContext,
  type ProvidedEvent,
} from 'synqroy/sdk';
import { NAMES, SITES, upcoming, type Contest, type Site } from './sites.js';

const VIEW = 'usen.competitive-programming.main';
const TAB = 'usen.competitive-programming.sources';

/** Which contests the main view lists. */
type Selected = Site | 'all';

/** A contest you said you took part in. It is kept for good. */
type Participated = Contest & { readonly site: Site };

/** A contest that has started leaves the site's list; it stays on the calendar this long. */
const KEEP_SECONDS = 30 * 86_400;

function eventFor(
  site: Site,
  c: Contest,
  took: boolean,
  checked: boolean | undefined,
): ProvidedEvent {
  return {
    ...(checked === undefined ? {} : { checked }),
    id: c.id,
    title: took ? `✓ ${c.title}` : c.title,
    semanticType: 'event',
    url: c.url,
    tags: took ? [site, 'participated'] : [site],
    temporal: time.interval(
      time.fromEpochSeconds(c.start),
      time.fromEpochSeconds(c.end),
      time.zone(),
    ),
  };
}

const seen = async (ctx: ExtensionContext, site: Site): Promise<Contest[] | undefined> =>
  (await ctx.api.storage.local.get<Contest[]>(`seen:${site}`)) ?? undefined;

/**
 * The contests you took part in are yours, not this computer's: they are kept with your account,
 * one small value per contest, so a new install, another device or the web has them too. The
 * lists of upcoming contests stay on the device, they are fetched again anyway.
 */
const TOOK = 'participated:';
const tookKey = (c: { site: Site; id: string }): string => `${TOOK}${c.site}:${c.id}`;

const migrated = new WeakSet<ExtensionContext>();

async function readMine(ctx: ExtensionContext): Promise<Participated[]> {
  if (!migrated.has(ctx)) {
    // The list used to be one value on this device only: move it to the account, once.
    migrated.add(ctx);
    const old = await ctx.api.storage.local.get<Participated[]>('participated');
    if (old !== null) {
      const have = await ctx.api.storage.synced.entries(TOOK);
      for (const c of old) {
        if (!(tookKey(c) in have)) {
          await withRetry(() => ctx.api.storage.synced.set(tookKey(c), c), { retries: 6 });
        }
      }
      await ctx.api.storage.local.delete('participated');
    }
  }
  return Object.values(await ctx.api.storage.synced.entries<Participated>(TOOK));
}

/** Saves only what differs from `before`, and forgets what is no longer in `after`. */
async function writeMine(
  ctx: ExtensionContext,
  before: readonly Participated[],
  after: readonly Participated[],
): Promise<void> {
  const keep = new Set(after.map(tookKey));
  for (const c of before) {
    if (keep.has(tookKey(c))) continue;
    await withRetry(() => ctx.api.storage.synced.delete(tookKey(c)), { retries: 6 });
  }
  const was = new Map(before.map((c) => [tookKey(c), JSON.stringify(c)]));
  for (const c of after) {
    if (was.get(tookKey(c)) === JSON.stringify(c)) continue;
    await withRetry(() => ctx.api.storage.synced.set(tookKey(c), c), { retries: 6 });
  }
}

/** Everything a redraw needs, read once: the app limits how often an extension may ask. */
async function read(ctx: ExtensionContext) {
  const settings = await ctx.api.settings.getAll();
  const mine = await readMine(ctx);
  const listed: Partial<Record<Site, Contest[]>> = {};
  for (const site of SITES) {
    const found = await seen(ctx, site);
    if (found !== undefined) listed[site] = found;
  }
  // Sites whose boxes were last set for you, so that switching that off can tick them again.
  const checking = (await ctx.api.storage.local.get<Site[]>('checking')) ?? [];
  return { settings, mine, listed, checking };
}

type State = Awaited<ReturnType<typeof read>>;

/** What each site was last given, so that a redraw which changes nothing asks the app nothing. */
const given = new WeakMap<ExtensionContext, Map<Site, string>>();

/** Each site's contests go to its own place; where that is, the person decides in Settings. */
async function provide(ctx: ExtensionContext, site: Site, events: ProvidedEvent[]) {
  const last = given.get(ctx) ?? new Map<Site, string>();
  given.set(ctx, last);
  const next = JSON.stringify(events);
  if (last.get(site) === next) return { added: 0 };
  const result = await set(ctx, site, events);
  last.set(site, next);
  return result;
}

async function set(ctx: ExtensionContext, site: Site, events: ProvidedEvent[]) {
  // An empty answer is only ever sent on purpose.
  const options = { allowEmpty: true };
  // The places are listed in the manifest (each with a colour of its own, far from the others), and
  // an app too old to know them refuses to install this version.
  return ctx.api.provided.set(site, events, { ...options, place: site });
}

/** Puts on the calendar what the last download and your choices add up to. No network. */
async function publish(ctx: ExtensionContext, site: Site, state: State): Promise<number> {
  const { settings } = state;
  if (settings[site] === false) {
    await provide(ctx, site, []);
    return 0;
  }
  const listed = state.listed[site];
  // Never downloaded: leave whatever is there.
  if (listed === undefined) return 0;
  const mine = state.mine.filter((c) => c.site === site);
  const took = new Set(mine.map((c) => c.id));
  const known = new Set(listed.map((c) => c.id));
  const all = [...listed, ...mine.filter((c) => !known.has(c.id))];
  const wanted = all.filter((c) => {
    if (took.has(c.id)) return true;
    if (settings.onlyParticipated === true) return false;
    return c.kinds.length === 0 || c.kinds.some((k) => (settings[k] ?? on(k)) === true);
  });
  const check = settings.checkOnlyParticipated === true;
  const checked = state.checking.includes(site);
  const result = await provide(
    ctx,
    site,
    wanted.map((c) => {
      const mineToo = took.has(c.id);
      return eventFor(site, c, mineToo, check ? mineToo : checked ? true : undefined);
    }),
  );
  if (check !== checked) {
    state.checking = check
      ? [...state.checking, site]
      : state.checking.filter((other) => other !== site);
    await ctx.api.storage.local.set('checking', state.checking);
  }
  return result.added;
}

async function download(ctx: ExtensionContext, site: Site): Promise<Contest[]> {
  const fresh = await upcoming(ctx, site);
  const before = (await seen(ctx, site)) ?? [];
  const now = Date.now() / 1000;
  const listed = new Set(fresh.map((c) => c.id));
  // Gone before it started means cancelled; gone afterwards means it has simply happened.
  const held = before.filter(
    (c) => !listed.has(c.id) && c.start <= now && c.end > now - KEEP_SECONDS,
  );
  const all = [...fresh, ...held];
  await ctx.api.storage.local.set(`seen:${site}`, all);
  return all;
}

/** What a kind is before anyone touches its setting: AtCoder's weekday contests start off. */
const on = (kind: string): boolean => kind !== 'atcoderWeekday';

interface Outcome {
  readonly added: number;
  readonly failed: readonly string[];
}

async function sync(ctx: ExtensionContext): Promise<Outcome> {
  const state = await read(ctx);
  let added = 0;
  const failed: string[] = [];
  for (const site of SITES) {
    try {
      // A site that is switched off is not contacted.
      if (state.settings[site] !== false) state.listed[site] = await download(ctx, site);
      added += await publish(ctx, site, state);
    } catch (error) {
      failed.push(NAMES[site]);
      ctx.api.log.warn(`${NAMES[site]}: ${String(error)}`);
    }
  }
  return { added, failed };
}

/** After a change of choices: redraw from what is stored, and download only what never was. */
async function redraw(ctx: ExtensionContext): Promise<void> {
  const state = await read(ctx);
  for (const site of SITES) {
    try {
      if (state.settings[site] !== false && state.listed[site] === undefined) {
        state.listed[site] = await download(ctx, site);
      }
      await publish(ctx, site, state);
    } catch (error) {
      ctx.api.log.warn(`${NAMES[site]}: ${String(error)}`);
    }
  }
}

/** A popup is a courtesy: the app limits how often they appear. */
async function say(ctx: ExtensionContext, text: string): Promise<void> {
  try {
    await ctx.api.window.showMessage(text);
  } catch (error) {
    if (!isSynqroyError(error) || error.code !== 'RATE_LIMITED') throw error;
  }
}

/** What the tab and the Contests page draw. */
function tab(state: State, selected: Selected) {
  return {
    kind: 'tab' as const,
    selected,
    sources: SITES.map((id) => ({ id, name: NAMES[id], on: state.settings[id] !== false })),
    showOnly: state.settings.onlyParticipated === true,
    checkOnly: state.settings.checkOnlyParticipated === true,
  };
}

function page(state: State, selected: Selected) {
  const { settings, mine, listed } = state;
  const rows = new Map<string, Participated & { participated: boolean }>();
  for (const c of mine) rows.set(`${c.site}/${c.id}`, { ...c, participated: true });
  for (const site of SITES) {
    for (const c of listed[site] ?? []) {
      const key = `${site}/${c.id}`;
      rows.set(key, { ...c, site, participated: rows.has(key) });
    }
  }
  return {
    kind: 'page' as const,
    title: selected === 'all' ? 'All contests' : NAMES[selected],
    off: selected !== 'all' && settings[selected] === false,
    contests: [...rows.values()]
      .filter((c) => settings[c.site] !== false && (selected === 'all' || c.site === selected))
      .sort((a, b) => a.start - b.start)
      .map(({ site, id, title, start, end, participated }) => ({
        site,
        source: NAMES[site],
        id,
        title,
        start,
        end,
        participated,
      })),
  };
}

export type Message = ReturnType<typeof tab> | ReturnType<typeof page>;

export type Request =
  | { readonly type: 'load' }
  | { readonly type: 'refresh' }
  | { readonly type: 'open'; readonly selected: Selected }
  | { readonly type: 'source'; readonly site: Site; readonly on: boolean }
  | {
      readonly type: 'setting';
      readonly key: 'onlyParticipated' | 'checkOnlyParticipated';
      readonly on: boolean;
    }
  | {
      readonly type: 'participated';
      readonly site: Site;
      readonly id: string;
      readonly on: boolean;
    };

async function mark(ctx: ExtensionContext, site: Site, id: string, took: boolean): Promise<void> {
  const state = await read(ctx);
  const before = state.mine;
  const rest = state.mine.filter((c) => c.site !== site || c.id !== id);
  const found =
    state.mine.find((c) => c.site === site && c.id === id) ??
    state.listed[site]?.find((c) => c.id === id);
  if (found === undefined) return;
  state.mine = took ? [...rest, { ...found, site }] : rest;
  await writeMine(ctx, before, state.mine);
  await publish(ctx, site, state);
}

export function activate(ctx: ExtensionContext): void {
  let queue: Promise<unknown> = Promise.resolve();
  // Everything that writes runs one at a time.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  let selected: Selected = 'all';
  const show = async (): Promise<void> => {
    const state = await read(ctx);
    await ctx.api.views.postMessage(TAB, tab(state, selected));
    await ctx.api.views.postMessage(VIEW, page(state, selected));
  };
  const open = async (what: Selected): Promise<void> => {
    selected = what;
    await ctx.api.views.reveal(VIEW);
    await show();
  };
  // Whatever arrives before the next one starts shares it: switching several settings in a row
  // must not do the same work once per switch.
  const shared = <T>(work: () => Promise<T>): (() => Promise<T>) => {
    let waiting: Promise<T> | undefined;
    return () => {
      waiting ??= serial(async () => {
        waiting = undefined;
        const result = await work();
        await show();
        return result;
      });
      return waiting;
    };
  };
  const run = shared(() => sync(ctx));
  const apply = shared(() => redraw(ctx));
  const report = (error: unknown): void => {
    ctx.api.log.warn(String(error));
  };
  const update = async (): Promise<void> => {
    const { added, failed } = await run();
    const missed = failed.length > 0 ? ` Could not update: ${failed.join(', ')}.` : '';
    await say(ctx, `Contests updated. New: ${String(added)}.${missed}`);
  };

  const receive = async (raw: unknown): Promise<void> => {
    const request = raw as Request;
    if (request.type === 'load') {
      await show();
    } else if (request.type === 'open') {
      await open(request.selected);
    } else if (request.type === 'refresh') {
      await update();
    } else if (request.type === 'participated') {
      await serial(async () => {
        await mark(ctx, request.site, request.id, request.on);
        await show();
      });
    } else {
      const key = request.type === 'source' ? request.site : request.key;
      await ctx.api.settings.update(key, request.on);
      await apply();
    }
  };

  ctx.subscriptions.push(
    ctx.api.commands.register('usen.competitive-programming.open', () => open('all')),
    ctx.api.commands.register('usen.competitive-programming.sync', update),
    ctx.api.scheduler.onJob('refresh', run),
    ctx.api.settings.onDidChange(() => {
      apply().catch(report);
    }),
    // The contests you took part in arrived from another device, or came back with a sign-in.
    ctx.api.storage.synced.onDidChange(() => {
      apply().catch(report);
    }),
    ctx.api.views.onDidReceiveMessage(VIEW, receive),
    ctx.api.views.onDidReceiveMessage(TAB, receive),
  );
  // Every start: put the contests you took part in (kept with your account) back on the calendar;
  // a new install also fetches the contest lists.
  if (ctx.activationReason === 'onInstall') run().catch(report);
  else if (ctx.activationReason === 'onStartupFinished') apply().catch(report);
}
