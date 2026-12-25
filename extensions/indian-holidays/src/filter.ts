/** Which holidays a person's filters let through. Pure: no calendar, no storage. */
import data from './data/holidays.json' with { type: 'json' };

export interface Holiday {
  readonly id: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  readonly name: string;
  readonly primary: string;
  readonly types: readonly string[];
  /** `'all'` for the whole country, else the codes of the states and territories. */
  readonly states: 'all' | readonly string[];
  /** Part of a state only (a district, a region), by state code. */
  readonly regions?: Readonly<Record<string, readonly string[]>>;
}

export interface State {
  readonly code: string;
  readonly name: string;
}

/**
 * The person's choices. An empty list means "no limit" for the primary types and the types. For
 * places, the holidays shown are the nationwide ones (when `nationwide`) plus those of `states`.
 */
export interface Filters {
  readonly nationwide: boolean;
  readonly states: readonly string[];
  readonly primary: readonly string[];
  readonly types: readonly string[];
}

export const HOLIDAYS: readonly Holiday[] = data.holidays as readonly Holiday[];
export const STATES: readonly State[] = data.states;
export const PRIMARY_TYPES: readonly string[] = data.primaryTypes;
export const TYPES: readonly string[] = data.types;

/** First run: the whole country's holidays, of every kind. */
export const DEFAULT_FILTERS: Filters = { nationwide: true, states: [], primary: [], types: [] };

const stateNames = new Map(STATES.map((s) => [s.code, s.name]));
export const stateName = (code: string): string => stateNames.get(code) ?? code;

export function matches(h: Holiday, f: Filters): boolean {
  const place =
    h.states === 'all' ? f.nationwide : h.states.some((code) => f.states.includes(code));
  return (
    place &&
    (f.primary.length === 0 || f.primary.includes(h.primary)) &&
    (f.types.length === 0 || h.types.some((t) => f.types.includes(t)))
  );
}

export const select = (f: Filters): Holiday[] => HOLIDAYS.filter((h) => matches(h, f));

const known = <T extends string>(value: unknown, allowed: readonly T[]): T[] =>
  Array.isArray(value)
    ? allowed.filter((a) => (value as unknown[]).includes(a)) // also drops duplicates, keeps order
    : [];

/** Whatever was stored or sent, as filters this version understands. Never throws. */
export function readFilters(raw: unknown): Filters {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_FILTERS;
  const r = raw as Partial<Record<keyof Filters, unknown>>;
  return {
    nationwide: typeof r.nationwide === 'boolean' ? r.nationwide : true,
    states: known(
      r.states,
      STATES.map((s) => s.code),
    ),
    primary: known(r.primary, PRIMARY_TYPES),
    types: known(r.types, TYPES),
  };
}

export interface Option {
  readonly id: string;
  readonly label: string;
  /** How many holidays of the two years have it. */
  readonly count: number;
}

function tally(keys: (h: Holiday) => readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const h of HOLIDAYS) for (const k of keys(h)) counts.set(k, (counts.get(k) ?? 0) + 1);
  return counts;
}

const byState = tally((h) => (h.states === 'all' ? [] : h.states));
const byPrimary = tally((h) => [h.primary]);
const byType = tally((h) => h.types);

export const NATIONWIDE_COUNT = HOLIDAYS.filter((h) => h.states === 'all').length;

export const OPTIONS = {
  states: STATES.map((s) => ({ id: s.code, label: s.name, count: byState.get(s.code) ?? 0 })),
  primary: PRIMARY_TYPES.map((p) => ({ id: p, label: p, count: byPrimary.get(p) ?? 0 })),
  types: TYPES.map((t) => ({ id: t, label: t, count: byType.get(t) ?? 0 })),
} satisfies Record<string, readonly Option[]>;

/** "All India", "Kerala", "Kerala, Goa" or "9 states and territories". */
export function where(h: Holiday): string {
  if (h.states === 'all') return 'All India';
  if (h.states.length <= 3) return h.states.map(stateName).join(', ');
  return `${String(h.states.length)} states and territories`;
}

/** The long form, for an event's description. */
export function describe(h: Holiday): string {
  const lines = [`${h.primary} · ${h.types.join(', ')}`];
  if (h.states === 'all') {
    lines.push('Observed across India.');
  } else {
    lines.push(`Observed in: ${h.states.map(stateName).join(', ')}.`);
    for (const [code, parts] of Object.entries(h.regions ?? {})) {
      lines.push(`${stateName(code)}: ${parts.join('; ')}.`);
    }
  }
  return lines.join('\n');
}
