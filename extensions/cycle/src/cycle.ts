/**
 * The arithmetic of a cycle: logged periods in, an estimate of the next one out. Dates are plain
 * `YYYY-MM-DD` days; nothing here knows the time of day or the time zone.
 */

/** One logged period. `end` is the last day of bleeding, absent while it is still going on. */
export interface Period {
  readonly start: string;
  readonly end?: string;
}

export const FLOWS = ['spotting', 'light', 'medium', 'heavy'] as const;
export const MOODS = ['good', 'calm', 'okay', 'low', 'irritable', 'anxious'] as const;
export const SYMPTOMS = [
  'cramps',
  'headache',
  'bloating',
  'tender',
  'fatigue',
  'nausea',
  'backache',
  'acne',
  'cravings',
  'poor sleep',
] as const;

/** What was written down for one day. */
export interface DayLog {
  readonly flow?: (typeof FLOWS)[number];
  readonly symptoms?: readonly string[];
  readonly mood?: (typeof MOODS)[number];
  readonly note?: string;
}

const DAY = 86_400_000;
const SHAPE = /^(\d{4})-(\d\d)-(\d\d)$/;

/** Whether `text` is a real calendar day written as `YYYY-MM-DD`. */
export function isDate(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const m = SHAPE.exec(text);
  if (m === null) return false;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    .toISOString()
    .startsWith(text);
}

const days = (text: string): number => {
  const m = SHAPE.exec(text);
  return Date.UTC(Number(m?.[1]), Number(m?.[2]) - 1, Number(m?.[3])) / DAY;
};
export const addDays = (text: string, n: number): string =>
  new Date((days(text) + n) * DAY).toISOString().slice(0, 10);
/** Whole days from `a` to `b` (negative when `b` is earlier). */
export const between = (a: string, b: string): number => days(b) - days(a);

/** Cycles shorter or longer than this are taken for a slip (or a long break) and left out. */
const SHORTEST = 18;
const LONGEST = 90;
/** How many of the latest cycles the estimate looks at. */
const RECENT = 6;
/** With fewer cycles than this, the range is widened: it is a guess. */
const FEW = 3;
/** A latest start this long ago says nothing about the next one. */
const STALE = 90;

const byStart = (periods: readonly Period[]): Period[] =>
  [...periods].sort((a, b) => a.start.localeCompare(b.start));

/** Days from each period's start to the next one's, in order, without the ones that look like slips. */
export function cycleLengths(periods: readonly Period[]): number[] {
  const sorted = byStart(periods);
  const out: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const gap = between(sorted[i - 1]?.start ?? '', sorted[i]?.start ?? '');
    if (gap >= SHORTEST && gap <= LONGEST) out.push(gap);
  }
  return out;
}

/** The estimate for the next cycle. */
export interface Prediction {
  /** The start of the latest logged period. */
  readonly last: string;
  readonly expected: string;
  /** The first and last days it may start on; the same day when the cycles never vary. */
  readonly earliest: string;
  readonly latest: string;
  /** How many cycles it is based on. */
  readonly cycles: number;
  /** True when too few cycles are logged for the range to mean much. */
  readonly few: boolean;
  readonly average: number;
  /** The days the fertile window may cover (an estimate), when asked for. */
  readonly window?: { readonly start: string; readonly end: string };
}

/** The next cycle, from the cycles logged so far; nothing until two periods are logged. */
export function predict(
  periods: readonly Period[],
  today: string,
  fertile = false,
): Prediction | undefined {
  const sorted = byStart(periods);
  const last = sorted[sorted.length - 1]?.start;
  if (last === undefined || between(last, today) > STALE) return undefined;
  const recent = cycleLengths(sorted).slice(-RECENT);
  if (recent.length === 0) return undefined;
  const average = Math.round(recent.reduce((a, b) => a + b, 0) / recent.length);
  const few = recent.length < FEW;
  const low = few ? average - 3 : Math.min(...recent);
  const high = few ? average + 3 : Math.max(...recent);
  const earliest = addDays(last, Math.min(low, average));
  const latest = addDays(last, Math.max(high, average));
  return {
    last,
    expected: addDays(last, average),
    earliest,
    latest,
    cycles: recent.length,
    few,
    average,
    // Ovulation is taken as 14 days before the start; the window is the 5 days before it and 1 after.
    ...(fertile ? { window: { start: addDays(earliest, -19), end: addDays(latest, -13) } } : {}),
  };
}

/** Where `today` stands against the estimate. */
export type Where =
  | { readonly kind: 'before'; readonly days: number }
  | { readonly kind: 'within' }
  | { readonly kind: 'late'; readonly days: number };

export function whereIs(p: Prediction, today: string): Where {
  if (today < p.earliest) return { kind: 'before', days: between(today, p.earliest) };
  if (today <= p.latest) return { kind: 'within' };
  return { kind: 'late', days: between(p.latest, today) };
}

/** The day of the cycle `today` is: 1 on the day the latest period started. */
export function cycleDay(periods: readonly Period[], today: string): number | undefined {
  const last = byStart(periods)
    .filter((p) => p.start <= today)
    .pop();
  if (last === undefined) return undefined;
  const day = between(last.start, today) + 1;
  return day <= STALE ? day : undefined;
}

export interface Stats {
  readonly periods: number;
  /** Average days from one start to the next, over the cycles that make sense. */
  readonly cycle?: number;
  readonly shortest?: number;
  readonly longest?: number;
  /** Average days of bleeding, over the periods with an end. */
  readonly length?: number;
}

export function statsOf(periods: readonly Period[]): Stats {
  const gaps = cycleLengths(periods);
  const lasts = periods
    .filter((p) => p.end !== undefined)
    .map((p) => between(p.start, p.end ?? p.start) + 1)
    .filter((n) => n >= 1 && n <= 15);
  const mean = (a: number[]): number => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  return {
    periods: periods.length,
    ...(gaps.length > 0
      ? { cycle: mean(gaps), shortest: Math.min(...gaps), longest: Math.max(...gaps) }
      : {}),
    ...(lasts.length > 0 ? { length: mean(lasts) } : {}),
  };
}

export type Edit =
  { readonly ok: true; readonly periods: Period[] } | { readonly ok: false; readonly why: string };

const refuse = (why: string): Edit => ({ ok: false, why });
const LONGEST_PERIOD = 15;

/** A period that started on `date`. */
export function startPeriod(periods: readonly Period[], date: unknown, today: string): Edit {
  if (!isDate(date)) return refuse('That is not a date.');
  if (date > today) return refuse('A period cannot start in the future.');
  for (const p of periods) {
    if (p.start === date) return refuse('A period is already logged as starting on that day.');
    if (p.end !== undefined && date >= p.start && date <= p.end) {
      return refuse('That day is inside a period you already logged.');
    }
  }
  return { ok: true, periods: byStart([...periods, { start: date }]) };
}

/** The latest period that began on or before `date` ends on it. */
export function endPeriod(periods: readonly Period[], date: unknown, today: string): Edit {
  if (!isDate(date)) return refuse('That is not a date.');
  if (date > today) return refuse('A period cannot end in the future.');
  const sorted = byStart(periods);
  const target = sorted.filter((p) => p.start <= date).pop();
  if (target === undefined) return refuse('No period was logged as started before that day.');
  if (between(target.start, date) + 1 > LONGEST_PERIOD) {
    return refuse(`That is more than ${String(LONGEST_PERIOD)} days after it started.`);
  }
  return {
    ok: true,
    periods: sorted.map((p) => (p.start === target.start ? { start: p.start, end: date } : p)),
  };
}

export function removePeriod(periods: readonly Period[], start: unknown): Edit {
  if (!isDate(start) || !periods.some((p) => p.start === start)) {
    return refuse('That period is not logged.');
  }
  return { ok: true, periods: periods.filter((p) => p.start !== start) };
}

const NOTE_MAX = 500;

/** A day's log reduced to what the page may store; nothing when it says nothing. */
export function cleanDay(input: unknown): DayLog | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const raw = input as Record<string, unknown>;
  const flow = FLOWS.find((f) => f === raw.flow);
  const mood = MOODS.find((m) => m === raw.mood);
  const symptoms = Array.isArray(raw.symptoms)
    ? SYMPTOMS.filter((s) => (raw.symptoms as unknown[]).includes(s))
    : [];
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, NOTE_MAX) : '';
  if (flow === undefined && mood === undefined && symptoms.length === 0 && note === '') {
    return undefined;
  }
  return {
    ...(flow === undefined ? {} : { flow }),
    ...(symptoms.length === 0 ? {} : { symptoms }),
    ...(mood === undefined ? {} : { mood }),
    ...(note === '' ? {} : { note }),
  };
}
