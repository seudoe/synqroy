/**
 * Indian holidays as provided events: the same list for everyone, kept on the device, that only
 * this extension can change. The holidays ship inside the package, so there is no network. Which
 * ones appear is the person's choice, made in the tab this extension adds.
 */
import {
  isSynqroyError,
  time,
  type ExtensionContext,
  type ProvidedEvent,
  type ProvidedResult,
} from 'synqroy/sdk';
import {
  DEFAULT_FILTERS,
  HOLIDAYS,
  NATIONWIDE_COUNT,
  OPTIONS,
  describe,
  readFilters,
  select,
  where,
  type Filters,
  type Holiday,
  type Option,
} from './filter.js';

const ID = 'synqroy.indian-holidays';
const TAB = `${ID}.filters`;
const PAGE = `${ID}.main`;
const COLLECTION = 'india';
const PLACE = 'indian-holidays';
/** What version 1 kept in storage: the ordinary events it had made. */
const OLD_STATE = 'holidays';

export interface Row {
  readonly id: string;
  readonly date: string;
  readonly name: string;
  readonly primary: string;
  readonly where: string;
}

export type Message =
  | {
      readonly kind: 'tab';
      readonly filters: Filters;
      readonly options: {
        readonly states: readonly Option[];
        readonly primary: readonly Option[];
        readonly types: readonly Option[];
      };
      readonly nationwide: number;
      readonly total: number;
      readonly matched: number;
      /** The next few that match, from today. */
      readonly next: readonly Row[];
    }
  | {
      readonly kind: 'page';
      readonly filters: Filters;
      readonly total: number;
      readonly matched: number;
      readonly rows: readonly Row[];
    };

export type Request =
  | { readonly type: 'load' }
  | { readonly type: 'filters'; readonly filters: Filters }
  | { readonly type: 'reset' }
  | { readonly type: 'open' }
  | { readonly type: 'refresh' };

const row = (h: Holiday): Row => ({
  id: h.id,
  date: h.date,
  name: h.name,
  primary: h.primary,
  where: where(h),
});

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const eventFor = (h: Holiday): ProvidedEvent => ({
  id: h.id,
  title: h.name,
  semanticType: 'event',
  availability: 'free',
  description: describe(h),
  tags: ['holiday', slug(h.primary)],
  temporal: time.allDay(h.date),
});

/** Removes the ordinary events version 1 made, once; the holidays come back as provided. */
async function retireOldEvents(ctx: ExtensionContext): Promise<void> {
  const old = await ctx.api.storage.local.get<Record<string, { id: string }>>(OLD_STATE);
  if (old === null) return;
  for (const { id } of Object.values(old)) {
    try {
      await ctx.api.items.delete([id]);
    } catch (error) {
      // The person may have deleted it already.
      if (!isSynqroyError(error) || error.code !== 'NOT_FOUND') throw error;
    }
  }
  await ctx.api.storage.local.delete(OLD_STATE);
}

const readSaved = async (ctx: ExtensionContext): Promise<Filters> =>
  readFilters(await ctx.api.storage.local.get('filters'));

/** What the app was last given, so that a redraw which changes nothing asks it nothing. */
const given = new WeakMap<ExtensionContext, string>();

/** Puts on the calendar what the filters let through. No network. */
async function publish(ctx: ExtensionContext, filters: Filters): Promise<ProvidedResult | null> {
  await retireOldEvents(ctx);
  const events = select(filters).map(eventFor);
  const next = JSON.stringify(events);
  if (given.get(ctx) === next) return null;
  // An empty list is on purpose here: the person chose filters that match nothing.
  const result = await ctx.api.provided.set(COLLECTION, events, {
    allowEmpty: true,
    place: PLACE,
  });
  given.set(ctx, next);
  return result;
}

const today = (): string => {
  const d = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

function tabMessage(filters: Filters): Message {
  const matched = select(filters);
  const now = today();
  return {
    kind: 'tab',
    filters,
    options: OPTIONS,
    nationwide: NATIONWIDE_COUNT,
    total: HOLIDAYS.length,
    matched: matched.length,
    next: matched
      .filter((h) => h.date >= now)
      .slice(0, 5)
      .map(row),
  };
}

function pageMessage(filters: Filters): Message {
  const matched = select(filters);
  return {
    kind: 'page',
    filters,
    total: HOLIDAYS.length,
    matched: matched.length,
    rows: matched.map(row),
  };
}

/** A popup is a courtesy: the app limits how often they appear. */
async function say(ctx: ExtensionContext, text: string): Promise<void> {
  try {
    await ctx.api.window.showMessage(text);
  } catch (error) {
    if (!isSynqroyError(error) || error.code !== 'RATE_LIMITED') throw error;
  }
}

export function activate(ctx: ExtensionContext): void {
  let queue: Promise<unknown> = Promise.resolve();
  // Everything that writes runs one at a time.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  const show = async (): Promise<void> => {
    const filters = await readSaved(ctx);
    await ctx.api.views.postMessage(TAB, tabMessage(filters));
    await ctx.api.views.postMessage(PAGE, pageMessage(filters));
  };
  // Choices that arrive before the next run starts share it: ticking several boxes in a row must
  // not rewrite the calendar once per box.
  let waiting: Promise<void> | undefined;
  const apply = (): Promise<void> => {
    waiting ??= serial(async () => {
      waiting = undefined;
      await publish(ctx, await readSaved(ctx));
      await show();
    });
    return waiting;
  };
  const save = (filters: Filters): Promise<void> =>
    serial(() => ctx.api.storage.local.set('filters', filters)).then(apply);
  const report = (error: unknown): void => {
    ctx.api.log.warn(String(error));
  };

  const receive = async (raw: unknown): Promise<void> => {
    const request = raw as Request;
    switch (request.type) {
      case 'load':
        await serial(show);
        break;
      case 'filters':
        await save(readFilters(request.filters));
        break;
      case 'reset':
        await save(DEFAULT_FILTERS);
        break;
      case 'open':
        await ctx.api.views.reveal(PAGE);
        await serial(show);
        break;
      case 'refresh': {
        given.delete(ctx);
        await apply();
        await say(ctx, 'Indian holidays are up to date.');
        break;
      }
    }
  };

  ctx.subscriptions.push(
    ctx.api.commands.register('synqroy.indian-holidays.open', async () => {
      await ctx.api.views.reveal(PAGE);
      await serial(show);
    }),
    ctx.api.commands.register('synqroy.indian-holidays.sync', () => receive({ type: 'refresh' })),
    ctx.api.views.onDidReceiveMessage(TAB, receive),
    ctx.api.views.onDidReceiveMessage(PAGE, receive),
  );
  // Every start puts the holidays back as they should be (a new year's file, an upgrade), cheaply.
  apply().catch(report);
}
