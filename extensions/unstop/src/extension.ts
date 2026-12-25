/**
 * Unstop opportunities. Browsing downloads nothing to the calendar: only the ones you join are
 * provided events, one folder for each of them, which only this extension can change. Their dates are
 * read again every 6 hours, so a round that moves on Unstop moves on your calendar.
 */
import { isSynqroyError, withRetry, type ExtensionContext, type ProvidedEvent } from 'synqroy/sdk';
import { eventsFor, lastDate, plan, type Joined, type Planned } from './events.js';
import {
  detail,
  KINDS,
  NAMES,
  search,
  type Kind,
  type Listing,
  type More,
  type Where,
} from './unstop.js';

const VIEW = 'usen.unstop.main';
const TAB = 'usen.unstop.tabs';
const PLACES: readonly Where[] = ['any', 'online', 'offline', 'hybrid'];

/** Something that ended this long ago leaves the calendar. */
const KEEP_SECONDS = 30 * 86_400;
const DAY = 86_400;

const keyOf = (j: { kind: Kind; id: number }): string => `${j.kind}:${String(j.id)}`;

/**
 * What you joined is yours, not this computer's: it is kept with your account, one small value per
 * item, so a new install, another device or the web has it too (and two devices joining different
 * things do not overwrite each other). Folders, reminders and the rest are rebuilt from it.
 */
const JOINED = 'joined:';

const migrated = new WeakSet<ExtensionContext>();

async function readJoined(ctx: ExtensionContext): Promise<Joined[]> {
  if (!migrated.has(ctx)) {
    // The list used to be one value on this device only: move it to the account, once.
    migrated.add(ctx);
    const old = await ctx.api.storage.local.get<Joined[]>('joined');
    if (old !== null) {
      const have = await ctx.api.storage.synced.entries(JOINED);
      for (const j of old) {
        if (!(JOINED + keyOf(j) in have)) {
          await withRetry(() => ctx.api.storage.synced.set(JOINED + keyOf(j), j), { retries: 6 });
        }
      }
      await ctx.api.storage.local.delete('joined');
    }
  }
  return Object.values(await ctx.api.storage.synced.entries<Joined>(JOINED));
}

/** Saves only what differs from `before`, and forgets what is no longer in `after`. */
async function writeJoined(
  ctx: ExtensionContext,
  before: readonly Joined[],
  after: readonly Joined[],
): Promise<void> {
  const keep = new Set(after.map(keyOf));
  for (const j of before) {
    if (keep.has(keyOf(j))) continue;
    await withRetry(() => ctx.api.storage.synced.delete(JOINED + keyOf(j)), { retries: 6 });
  }
  const was = new Map(before.map((j) => [keyOf(j), JSON.stringify(j)]));
  for (const j of after) {
    if (was.get(keyOf(j)) === JSON.stringify(j)) continue;
    await withRetry(() => ctx.api.storage.synced.set(JOINED + keyOf(j), j), { retries: 6 });
  }
}

/** Everything a redraw needs, read once: the app limits how often an extension may ask. */
async function read(ctx: ExtensionContext) {
  const settings = await ctx.api.settings.getAll();
  const joined = await readJoined(ctx);
  // Collections that have had events, so that an emptied one is cleared and an unused one never made.
  // Before folders were per item these were the kinds themselves, which clears the old ones too.
  const used = (await ctx.api.storage.local.get<string[]>('used')) ?? [];
  const reminded = (await ctx.api.storage.local.get<string[]>('reminded')) ?? [];
  return { settings, joined, used, reminded };
}

type State = Awaited<ReturnType<typeof read>>;

const on = (state: State, kind: Kind): boolean => state.settings[kind] !== false;

/** What each collection was last given, so that a redraw which changes nothing asks the app nothing. */
const given = new WeakMap<ExtensionContext, Map<string, string>>();

/** One collection, and so one folder, for each item you joined. */
const collectionOf = (j: Joined): string => `${j.kind}-${String(j.id)}`;

async function set(
  ctx: ExtensionContext,
  name: string,
  events: ProvidedEvent[],
  folder: string,
  bringBack = false,
) {
  const options = { allowEmpty: true };
  try {
    return await ctx.api.provided.set(name, events, {
      ...options,
      folder,
      folderColor: 'auto',
      ...(bringBack ? { bringBack } : {}),
    });
  } catch (error) {
    // An app too old to know folders refuses the key; say less.
    if (!String(error).includes('Unrecognized key')) throw error;
    return ctx.api.provided.set(name, events, options);
  }
}

/** The folder's name: what kind of thing it holds, then which one. */
const folderName = (j: Joined): string =>
  `${NAMES[j.kind].replace(/s$/, '')} · ${j.title.trim()}`.slice(0, 80);

/** Folders were named after the item alone, and had no colour of their own; make them again. */
const LAYOUT = 2;

/** Puts on the calendar what you joined. No network. */
async function publish(ctx: ExtensionContext, state: State): Promise<void> {
  const last = given.get(ctx) ?? new Map<string, string>();
  given.set(ctx, last);
  if ((await ctx.api.storage.local.get<number>('layout')) !== LAYOUT) {
    for (const name of state.used) {
      await set(ctx, name, [], name);
      last.delete(name);
    }
    state.used = [];
    await ctx.api.storage.local.set('used', []);
    await ctx.api.storage.local.set('layout', LAYOUT);
  }
  const wanted = new Map<string, { events: ProvidedEvent[]; folder: string }>();
  for (const j of state.joined) {
    if (!on(state, j.kind)) continue;
    wanted.set(collectionOf(j), {
      events: eventsFor(j),
      folder: folderName(j),
    });
  }
  const names = [...new Set([...state.used, ...wanted.keys()])];
  for (const name of names) {
    const now = wanted.get(name);
    const events = now?.events ?? [];
    if (events.length === 0 && !state.used.includes(name)) continue;
    const next = JSON.stringify(events);
    if (last.get(name) === next) continue;
    await set(ctx, name, events, now?.folder ?? name);
    last.set(name, next);
    const used =
      events.length > 0
        ? [...new Set([...state.used, name])]
        : state.used.filter((u) => u !== name);
    if (used.length !== state.used.length) {
      state.used = used;
      await ctx.api.storage.local.set('used', used);
    }
  }
}

/**
 * Asks the app about each item you joined, with the events it already has, and adds up how many of
 * them you put in the Trash (moving a folder there counts). Nothing is fetched, and nothing changes.
 * With `back` it puts them on the calendar again, in their folder, made again if it is gone.
 */
async function trashTally(ctx: ExtensionContext, state: State, back = false): Promise<number> {
  let total = 0;
  for (const j of state.joined) {
    if (!on(state, j.kind)) continue;
    const events = eventsFor(j);
    if (events.length === 0) continue;
    try {
      const result = await set(ctx, collectionOf(j), events, folderName(j), back);
      total += result.trashed ?? 0;
    } catch (error) {
      // Too many at once: what is left is counted the next time.
      if (isSynqroyError(error) && error.code === 'RATE_LIMITED') break;
      throw error;
    }
  }
  return total;
}

/** A popup is a courtesy: the app limits how often they appear. */
async function say(ctx: ExtensionContext, text: string): Promise<void> {
  try {
    await ctx.api.window.showMessage(text);
  } catch (error) {
    if (!isSynqroyError(error) || error.code !== 'RATE_LIMITED') throw error;
  }
}

const dayText = (epoch: number): string =>
  new Date(epoch * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** One popup for everything that closes within the days asked for, once for each closing time. */
async function remind(ctx: ExtensionContext, state: State): Promise<void> {
  const days = state.settings.remindDays;
  const ahead = (typeof days === 'number' ? days : 1) * DAY;
  const now = Date.now() / 1000;
  const keyFor = (j: Joined): string => `${keyOf(j)}@${String(j.closes)}`;
  const due =
    ahead <= 0
      ? []
      : state.joined.filter(
          (j) =>
            on(state, j.kind) &&
            j.closes > now &&
            j.closes - now <= ahead &&
            !state.reminded.includes(keyFor(j)),
        );
  const live = state.joined.map(keyFor);
  const next = [...state.reminded.filter((k) => live.includes(k)), ...due.map(keyFor)];
  if (next.length !== state.reminded.length || due.length > 0) {
    state.reminded = next;
    await ctx.api.storage.local.set('reminded', next);
  }
  if (due.length > 0) {
    const list = due.map((j) => `${j.title} (${dayText(j.closes)})`).join('; ');
    await say(ctx, `Registration closing soon: ${list}.`);
  }
}

interface Outcome {
  readonly changed: number;
  readonly failed: number;
}

/** Reads the dates of everything you joined again. A failure leaves that item as it was. */
async function sync(ctx: ExtensionContext): Promise<Outcome> {
  const state = await read(ctx);
  const now = Date.now() / 1000;
  const next: Joined[] = [];
  let changed = 0;
  let failed = 0;
  for (const j of state.joined) {
    if (lastDate(j) < now - KEEP_SECONDS) continue;
    // Once everything has happened there is nothing left to move.
    if (lastDate(j) < now) {
      next.push(j);
      continue;
    }
    try {
      const d = await detail(ctx, j.id);
      const fresh: Joined = {
        ...j,
        title: d.title === '' ? j.title : d.title,
        opens: d.opens ?? j.opens,
        closes: d.closes ?? j.closes,
        stages: d.stages,
      };
      if (JSON.stringify(fresh) !== JSON.stringify(j)) changed += 1;
      next.push(fresh);
    } catch (error) {
      failed += 1;
      ctx.api.log.warn(`${j.title}: ${String(error)}`);
      next.push(j);
    }
  }
  const before = state.joined;
  state.joined = next;
  await writeJoined(ctx, before, next);
  await publish(ctx, state);
  await remind(ctx, state);
  return { changed, failed };
}

/** After a change of choices: redraw from what is stored. */
async function redraw(ctx: ExtensionContext): Promise<void> {
  await publish(ctx, await read(ctx));
}

/** A listing as the page draws it. */
export interface Row extends Listing {
  readonly joined: boolean;
}

export type Message =
  | {
      readonly kind: 'init';
      readonly tabs: readonly {
        readonly kind: Kind;
        readonly name: string;
        readonly on: boolean;
      }[];
      readonly mine: readonly Row[];
    }
  | {
      readonly kind: 'results';
      readonly seq: number;
      readonly page: number;
      readonly lastPage: number;
      readonly total: number;
      readonly rows: readonly Row[];
    }
  | { readonly kind: 'failed'; readonly seq: number; readonly message: string }
  /** One opportunity in full: what joining adds to the calendar, prizes, who may take part. */
  | {
      readonly kind: 'about';
      readonly seq: number;
      readonly row: Row;
      readonly events: readonly Planned[];
      readonly more: More;
    }
  | { readonly kind: 'aboutFailed'; readonly seq: number; readonly message: string }
  /** The left-bar tab: each kind, how many you joined in it, and whether it is on. */
  | {
      readonly kind: 'side';
      readonly tabs: readonly {
        readonly kind: Kind;
        readonly name: string;
        readonly on: boolean;
        readonly joined: number;
      }[];
      readonly joined: number;
      /** How many events of what you joined are in the Trash. */
      readonly trashed: number;
    }
  /** Switch the main page to a kind, or to what you joined. */
  | { readonly kind: 'show'; readonly tab: Kind | 'joined' };

export type Request =
  | { readonly type: 'load' }
  | { readonly type: 'refresh' }
  /** Look again at what is in the Trash. */
  | { readonly type: 'check' }
  /** Put what you moved to the Trash back on the calendar. */
  | { readonly type: 'restore' }
  | { readonly type: 'open'; readonly tab: Kind | 'joined' }
  | {
      readonly type: 'search';
      readonly seq: number;
      readonly kind: Kind;
      readonly text: string;
      readonly openOnly: boolean;
      readonly where: Where;
      readonly page: number;
    }
  | { readonly type: 'join'; readonly kind: Kind; readonly id: number; readonly on: boolean }
  /** Everything about one item the page was shown. */
  | { readonly type: 'about'; readonly seq: number; readonly kind: Kind; readonly id: number }
  /** Open an item on Unstop in the browser. The page names it; the address is the one we stored. */
  | { readonly type: 'visit'; readonly kind: Kind; readonly id: number }
  | { readonly type: 'setting'; readonly key: Kind; readonly on: boolean };

const asRow = (l: Listing): Row => ({ ...l, joined: true });

export function activate(ctx: ExtensionContext): void {
  let queue: Promise<unknown> = Promise.resolve();
  // Everything that writes runs one at a time.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  /** The last search results, by key: a join names one of these, so the page never supplies data. */
  const recent = new Map<string, Listing>();
  const post = (message: Message): Promise<void> => ctx.api.views.postMessage(VIEW, message);
  const init = async (): Promise<void> => {
    const state = await read(ctx);
    await post({
      kind: 'init',
      tabs: KINDS.map((kind) => ({ kind, name: NAMES[kind], on: on(state, kind) })),
      mine: [...state.joined].sort((a, b) => a.closes - b.closes).map(asRow),
    });
    await ctx.api.views.postMessage(TAB, {
      kind: 'side',
      tabs: KINDS.map((kind) => ({
        kind,
        name: NAMES[kind],
        on: on(state, kind),
        joined: state.joined.filter((j) => j.kind === kind).length,
      })),
      joined: state.joined.length,
      trashed,
    } satisfies Message);
  };
  /** How many events of what you joined are in the Trash, as of the last time we asked. */
  let trashed = 0;
  const look = (): Promise<void> =>
    serial(async () => {
      trashed = await trashTally(ctx, await read(ctx));
    });
  const restore = (): Promise<void> =>
    serial(async () => {
      const state = await read(ctx);
      const count = trashed;
      await trashTally(ctx, state, true);
      trashed = 0;
      await init();
      await say(
        ctx,
        count > 0
          ? `Unstop: ${String(count)} ${count === 1 ? 'event is' : 'events are'} back on your calendar.`
          : 'Unstop: nothing was in the Trash.',
      );
    });
  // Whatever arrives before the next one starts shares it: switching several settings in a row
  // must not do the same work once per switch.
  const shared = <T>(work: () => Promise<T>): (() => Promise<T>) => {
    let waiting: Promise<T> | undefined;
    return () => {
      waiting ??= serial(async () => {
        waiting = undefined;
        const result = await work();
        await init();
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
  const open = async (tab?: Kind | 'joined'): Promise<void> => {
    await ctx.api.views.reveal(VIEW);
    await init();
    if (tab !== undefined) await post({ kind: 'show', tab });
  };
  const update = async (): Promise<void> => {
    const { changed, failed } = await run();
    const moved = changed > 0 ? ` ${String(changed)} changed.` : ' No dates changed.';
    const missed = failed > 0 ? ` Could not read ${String(failed)}.` : '';
    await say(ctx, `Unstop dates updated.${moved}${missed}`);
  };

  const find = async (request: Extract<Request, { type: 'search' }>): Promise<void> => {
    try {
      if (!KINDS.includes(request.kind)) throw new Error('That is not a kind of opportunity.');
      const [found, state] = await Promise.all([
        search(ctx, {
          kind: request.kind,
          text: typeof request.text === 'string' ? request.text : '',
          openOnly: request.openOnly,
          where: PLACES.includes(request.where) ? request.where : 'any',
          page: Number.isFinite(request.page) ? Math.max(1, Math.floor(request.page)) : 1,
        }),
        read(ctx),
      ]);
      const mine = new Set(state.joined.map(keyOf));
      for (const l of found.items) recent.set(keyOf(l), l);
      await post({
        kind: 'results',
        seq: request.seq,
        page: request.page,
        lastPage: found.lastPage,
        total: found.total,
        rows: found.items.map((l) => ({ ...l, joined: mine.has(keyOf(l)) })),
      });
    } catch (error) {
      await post({ kind: 'failed', seq: request.seq, message: String(error) });
    }
  };

  const about = async (request: Extract<Request, { type: 'about' }>): Promise<void> => {
    const key = keyOf(request);
    const state = await read(ctx);
    const mine = state.joined.find((j) => keyOf(j) === key);
    const known = mine ?? recent.get(key);
    if (known === undefined) return;
    try {
      const d = await detail(ctx, request.id);
      const closes = d.closes ?? known.closes;
      const events = plan({ ...known, closes, stages: d.stages });
      await post({
        kind: 'about',
        seq: request.seq,
        row: { ...known, closes, joined: mine !== undefined },
        events,
        more: d.more,
      });
    } catch (error) {
      await post({ kind: 'aboutFailed', seq: request.seq, message: String(error) });
    }
  };

  const join = async (kind: Kind, id: number, joining: boolean): Promise<void> => {
    const state = await read(ctx);
    const before = state.joined;
    const key = keyOf({ kind, id });
    const rest = state.joined.filter((j) => keyOf(j) !== key);
    if (!joining) {
      state.joined = rest;
    } else {
      const known = state.joined.find((j) => keyOf(j) === key) ?? recent.get(key);
      if (known === undefined) return;
      let stages: Joined['stages'] = [];
      let closes = known.closes;
      try {
        const d = await detail(ctx, id);
        stages = d.stages;
        closes = d.closes ?? closes;
      } catch (error) {
        // The next update reads them again.
        ctx.api.log.warn(`${known.title}: ${String(error)}`);
      }
      state.joined = [...rest, { ...known, closes, stages }];
    }
    await writeJoined(ctx, before, state.joined);
    await publish(ctx, state);
    await init();
  };

  const receive = async (raw: unknown): Promise<void> => {
    const request = raw as Request;
    if (request.type === 'load') {
      await look();
      await init();
    } else if (request.type === 'check') {
      // The left-bar tab asks when you come back to it, so a folder you just moved shows up.
      await look();
      await init();
    } else if (request.type === 'restore') {
      await restore();
    } else if (request.type === 'open') {
      if (request.tab === 'joined' || KINDS.includes(request.tab)) await open(request.tab);
    } else if (request.type === 'search') {
      await find(request);
    } else if (request.type === 'refresh') {
      await update();
    } else if (request.type === 'about') {
      if (!KINDS.includes(request.kind)) return;
      await about({ ...request, seq: Math.floor(request.seq) || 0 });
    } else if (request.type === 'visit') {
      if (!KINDS.includes(request.kind)) return;
      const key = keyOf({ kind: request.kind, id: request.id });
      const state = await read(ctx);
      const known = state.joined.find((j) => keyOf(j) === key) ?? recent.get(key);
      if (known === undefined) return;
      try {
        await ctx.api.window.openExternal(known.url);
      } catch (error) {
        await ctx.api.window.showMessage(
          `Could not open ${known.title}: ${String(error)}`,
          'error',
        );
      }
    } else if (request.type === 'join') {
      if (!KINDS.includes(request.kind)) return;
      await serial(() => join(request.kind, request.id, request.on));
    } else if (KINDS.includes(request.key)) {
      await ctx.api.settings.update(request.key, request.on);
      await apply();
    }
  };

  ctx.subscriptions.push(
    ctx.api.commands.register('usen.unstop.open', () => open()),
    ctx.api.commands.register('usen.unstop.sync', update),
    ctx.api.scheduler.onJob('refresh', run),
    ctx.api.settings.onDidChange(() => {
      apply().catch(report);
    }),
    // What you joined arrived from another device, or came back with a sign-in.
    ctx.api.storage.synced.onDidChange(() => {
      apply().catch(report);
    }),
    ctx.api.views.onDidReceiveMessage(VIEW, receive),
    ctx.api.views.onDidReceiveMessage(TAB, receive),
  );
  // Every start: what you joined is kept with your account, so put it back on the calendar (no
  // network). This is what fills a new install, a new computer or the web after a sign-in. (The app
  // starts the extension this way when it opens, and when your saved data arrives.)
  if (ctx.activationReason === 'onStartupFinished') apply().catch(report);
}
