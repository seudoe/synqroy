import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILTERS,
  HOLIDAYS,
  NATIONWIDE_COUNT,
  OPTIONS,
  PRIMARY_TYPES,
  STATES,
  TYPES,
  describe as longForm,
  matches,
  readFilters,
  select,
  where,
  type Filters,
  type Holiday,
} from '../../src/filter.js';

const f = (over: Partial<Filters>): Filters => ({ ...DEFAULT_FILTERS, ...over });
const find = (id: string): Holiday => {
  const h = HOLIDAYS.find((x) => x.id === id);
  if (h === undefined) throw new Error(`no ${id}`);
  return h;
};

describe('the holiday data', () => {
  it('holds both years, every entry once', () => {
    expect(HOLIDAYS).toHaveLength(886);
    expect(new Set(HOLIDAYS.map((h) => h.id)).size).toBe(HOLIDAYS.length);
    const years = new Set(HOLIDAYS.map((h) => h.date.slice(0, 4)));
    expect([...years].sort()).toEqual(['2026', '2027']);
    expect(HOLIDAYS.every((h) => /^\d{4}-\d{2}-\d{2}$/.test(h.date))).toBe(true);
  });

  it('only names states, kinds and types it lists', () => {
    const codes = new Set(STATES.map((s) => s.code));
    for (const h of HOLIDAYS) {
      if (h.states !== 'all') for (const c of h.states) expect(codes.has(c)).toBe(true);
      expect(PRIMARY_TYPES).toContain(h.primary);
      for (const t of h.types) expect(TYPES).toContain(t);
    }
    expect(STATES).toHaveLength(36);
  });

  it('counts what each option would add', () => {
    expect(OPTIONS.states.find((o) => o.id === 'KL')?.count).toBeGreaterThan(0);
    expect(OPTIONS.primary.reduce((n, o) => n + o.count, 0)).toBe(HOLIDAYS.length);
    expect(NATIONWIDE_COUNT).toBe(141);
  });
});

describe('filters', () => {
  it('starts with the nationwide holidays of every kind', () => {
    const shown = select(DEFAULT_FILTERS);
    expect(shown).toHaveLength(NATIONWIDE_COUNT);
    expect(shown.every((h) => h.states === 'all')).toBe(true);
  });

  it('adds the chosen states to the nationwide ones, or replaces them', () => {
    const kerala = select(f({ states: ['KL'] }));
    expect(kerala.length).toBeGreaterThan(NATIONWIDE_COUNT);
    expect(kerala.every((h) => h.states === 'all' || h.states.includes('KL'))).toBe(true);
    const only = select(f({ nationwide: false, states: ['KL'] }));
    expect(only.length).toBe(kerala.length - NATIONWIDE_COUNT);
    expect(only.every((h) => h.states !== 'all')).toBe(true);
  });

  it('joins several states, and shows nothing when no place is chosen', () => {
    const one = select(f({ nationwide: false, states: ['KL'] })).length;
    const two = select(f({ nationwide: false, states: ['KL', 'GA'] })).length;
    expect(two).toBeGreaterThan(one);
    expect(select(f({ nationwide: false }))).toEqual([]);
  });

  it('narrows by kind and by type, both together', () => {
    const gazetted = select(f({ primary: ['Gazetted Holiday'] }));
    expect(gazetted.length).toBeGreaterThan(0);
    expect(gazetted.every((h) => h.primary === 'Gazetted Holiday')).toBe(true);
    const both = select(f({ primary: ['Gazetted Holiday'], types: ['Hinduism'] }));
    expect(both.length).toBeGreaterThan(0);
    expect(both.length).toBeLessThan(gazetted.length);
    expect(both.every((h) => h.types.includes('Hinduism'))).toBe(true);
    // Two kinds are an "or".
    expect(select(f({ primary: ['Season', 'Christian'] }))).toHaveLength(10);
  });

  it('knows a whole-country holiday from a state one on the same day', () => {
    const everywhere = find('makar-sankranti-2026-01-14-restricted-holiday');
    const some = find('makar-sankranti-2026-01-14-state-holiday');
    expect(matches(everywhere, f({ states: ['AR'] }))).toBe(true);
    expect(matches(some, f({ states: ['KL'] }))).toBe(false);
    expect(matches(some, f({ states: ['AR'] }))).toBe(true);
  });

  it('reads whatever was stored without breaking', () => {
    expect(readFilters(null)).toEqual(DEFAULT_FILTERS);
    expect(readFilters('nonsense')).toEqual(DEFAULT_FILTERS);
    expect(
      readFilters({
        nationwide: false,
        states: ['KL', 'KL', 'XX', 7],
        primary: ['Season', 'Nope'],
        types: 'Hinduism',
      }),
    ).toEqual({ nationwide: false, states: ['KL'], primary: ['Season'], types: [] });
  });
});

describe('wording', () => {
  it('says where a holiday is observed', () => {
    expect(where(find('makar-sankranti-2026-01-14-restricted-holiday'))).toBe('All India');
    expect(where(find('bhogi-2026-01-14-state-holiday'))).toBe('Andhra Pradesh, Telangana');
    expect(where(find('makar-sankranti-2026-01-14-state-holiday'))).toMatch(
      /states and territories/,
    );
  });

  it('keeps district details in the long form', () => {
    const text = longForm(find('bhogi-2026-01-14-state-holiday-2'));
    expect(text).toContain('Observed in: Puducherry.');
    expect(text).toContain('Puducherry: Puducherry, Karaikal and Yanam regions.');
  });
});
