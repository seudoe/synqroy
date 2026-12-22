/**
 * Cycle: log your periods and see an estimate of the next one on your calendar. Everything is kept
 * in this extension's own storage and nothing leaves the computer: it has no network access.
 * Only what is neutral goes on the calendar (a day-1 mark and an estimate); symptoms, mood and notes
 * stay in the extension.
 */
import { isSynqroyError, time, type ExtensionContext } from 'synqroy/sdk';
import {
  addDays,
  between,
  cleanDay,
  cycleDay,
  endPeriod,
  isDate,
  predict,
  removePeriod,
  startPeriod,
  statsOf,
  whereIs,
  type DayLog,
  type Edit,
  type Period,
  type Prediction,
  type Stats,
  type Where,
} from './cycle.js';
import { eventsFor } from './events.js';
import { dueReminders } from './remind.js';

const VIEW = 'usen.cycle.main';
const TAB = 'usen.cycle.tabs';
const COLLECTION = 'cycle';

/** Day notes older than this are forgotten. */
const KEEP_NOTES_DAYS = 800;

/** What a page draws: everything, read once. */
export interface Snapshot {
  readonly today: string;
  readonly periods: readonly Period[];
  readonly days: Readonly<Record<string, DayLog>>;
  readonly prediction?: Prediction;
  readonly where?: Where;
  /** The day of the cycle today is. */
  readonly day?: number;
  /** The latest period began recently and has no end logged yet. */
  readonly open: boolean;
  readonly stats: Stats;
  readonly fertile: boolean;
  readonly calendar: boolean;
}

export type Message =
  | ({ readonly kind: 'main' } & Snapshot)
  | ({ readonly kind: 'side' } & Snapshot)
  | { readonly kind: 'note'; readonly ok: boolean; readonly text: string };

export type Request =
  | { readonly type: 'load' }
  | { readonly type: 'open' }
  | { readonly type: 'start'; readonly date: string }
  | { readonly type: 'end'; readonly date: string }
  | { readonly type: 'remove'; readonly start: string }
  | { readonly type: 'day'; readonly date: string; readonly log: unknown };

/** Today as a plain date, in the person's own time zone. */
export function todayIn(zone: string, at: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

async function snapshot(ctx: ExtensionContext): Promise<Snapshot> {
  const settings = await ctx.api.settings.getAll();
  const periods = (await ctx.api.storage.local.get<Period[]>('periods')) ?? [];
  const days = (await ctx.api.storage.local.get<Record<string, DayLog>>('days')) ?? {};
  const today = todayIn(time.zone());
  const fertile = settings.fertile === true;
  const prediction = predict(periods, today, fertile);
  const latest = [...periods].sort((a, b) => a.start.localeCompare(b.start)).pop();
  const stats = statsOf(periods);
  const day = cycleDay(periods, today);
  return {
    today,
    periods: [...periods].sort((a, b) => b.start.localeCompare(a.start)),
    days,
    ...(prediction === undefined ? {} : { prediction, where: whereIs(prediction, today) }),
    ...(day === undefined ? {} : { day }),
    open:
      latest !== undefined &&
      latest.end === undefined &&
      latest.start <= today &&
      between(latest.start, today) < 15,
    stats,
    fertile,
    calendar: settings.calendar !== false,
  };
}

/** What each collection was last given, so that a redraw which changes nothing asks the app nothing. */
const given = new WeakMap<ExtensionContext, string>();

async function publish(ctx: ExtensionContext, state: Snapshot): Promise<void> {
  const events = state.calendar ? eventsFor(state.periods, state.prediction, state.today) : [];
  const key = JSON.stringify(events);
  if (given.get(ctx) === key) return;
  const options = { allowEmpty: true };
  try {
    await ctx.api.provided.set(COLLECTION, events, {
      ...options,
      folder: 'Cycle',
      folderColor: 'auto',
    });
  } catch (error) {
    // An app too old to know folders refuses the key; say less.
    if (!String(error).includes('Unrecognized key')) throw error;
    await ctx.api.provided.set(COLLECTION, events, options);
  }
  given.set(ctx, key);
}

async function remind(ctx: ExtensionContext, state: Snapshot): Promise<void> {
  const settings = await ctx.api.settings.getAll();
  const said = (await ctx.api.storage.local.get<string[]>('said')) ?? [];
  const due = dueReminders(
    state.prediction,
    state.today,
    {
      days: typeof settings.remindDays === 'number' ? settings.remindDays : 2,
      log: settings.remindLog !== false,
    },
    said,
  );
  for (const r of due) await ctx.api.window.showMessage(r.text);
  if (due.length > 0) {
    await ctx.api.storage.local.set('said', [...said, ...due.map((r) => r.key)].slice(-40));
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
  const report = (error: unknown): Promise<void> =>
    ctx.api.window.showMessage(
      `Cycle: ${isSynqroyError(error) ? error.message : 'something went wrong.'}`,
      'error',
    );
  const note = (ok: boolean, text: string): Promise<void> =>
    ctx.api.views.postMessage(VIEW, { kind: 'note', ok, text } satisfies Message);

  /** Draws both pages, and keeps the calendar and the reminders in step. */
  const refresh = async (): Promise<void> => {
    const state = await snapshot(ctx);
    await publish(ctx, state);
    await ctx.api.views.postMessage(VIEW, { kind: 'main', ...state } satisfies Message);
    await ctx.api.views.postMessage(TAB, { kind: 'side', ...state } satisfies Message);
  };
  const check = async (): Promise<void> => {
    await refresh();
    await remind(ctx, await snapshot(ctx));
  };

  /** Applies an edit to the periods, then redraws. */
  const edit = async (change: (periods: Period[], today: string) => Edit, said: string) => {
    const periods = (await ctx.api.storage.local.get<Period[]>('periods')) ?? [];
    const result = change(periods, todayIn(time.zone()));
    if (!result.ok) return note(false, result.why);
    await ctx.api.storage.local.set('periods', result.periods);
    await refresh();
    return note(true, said);
  };

  const saveDay = async (date: string, log: unknown): Promise<void> => {
    if (!isDate(date) || date > todayIn(time.zone())) {
      return note(false, 'Pick a day that is not in the future.');
    }
    const before = (await ctx.api.storage.local.get<Record<string, DayLog>>('days')) ?? {};
    const clean = cleanDay(log);
    const oldest = addDays(todayIn(time.zone()), -KEEP_NOTES_DAYS);
    const days = Object.fromEntries([
      ...Object.entries(before).filter(([key]) => key !== date && key >= oldest),
      ...(clean === undefined ? [] : [[date, clean] as const]),
    ]);
    await ctx.api.storage.local.set('days', days);
    await refresh();
    return note(true, clean === undefined ? 'Cleared.' : 'Saved.');
  };

  const open = async (): Promise<void> => {
    await ctx.api.views.reveal(VIEW);
  };

  const receive = (message: unknown): Promise<void> =>
    serial(async () => {
      const request = message as Request;
      switch (request.type) {
        case 'load':
          return refresh();
        case 'open':
          return open();
        case 'start':
          return edit((p, today) => startPeriod(p, request.date, today), 'Logged.');
        case 'end':
          return edit((p, today) => endPeriod(p, request.date, today), 'Logged.');
        case 'remove':
          return edit((p) => removePeriod(p, request.start), 'Removed.');
        case 'day':
          return saveDay(request.date, request.log);
      }
    }).catch(report);

  ctx.subscriptions.push(
    ctx.api.commands.register('usen.cycle.open', () => open()),
    ctx.api.commands.register('usen.cycle.start', () =>
      serial(() =>
        edit((p, today) => startPeriod(p, today, today), 'Logged.').then(() => undefined),
      ).catch(report),
    ),
    ctx.api.scheduler.onJob('check', () => serial(check).catch(report)),
    ctx.api.settings.onDidChange(() => {
      serial(refresh).catch(report);
    }),
    ctx.api.views.onDidReceiveMessage(VIEW, receive),
    ctx.api.views.onDidReceiveMessage(TAB, receive),
  );
  serial(check).catch(report);
}
