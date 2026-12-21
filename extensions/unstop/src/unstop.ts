/** What Unstop's public listing sends, and the little of it that is kept. */
import type { ExtensionContext } from 'synqroy/sdk';

export type Kind = 'hackathons' | 'internships' | 'competitions' | 'jobs';

export const KINDS: readonly Kind[] = ['hackathons', 'internships', 'competitions', 'jobs'];

export const NAMES: Record<Kind, string> = {
  hackathons: 'Hackathons',
  internships: 'Internships',
  competitions: 'Competitions',
  jobs: 'Jobs',
};

/** Where an opportunity takes place; the listing's own words. */
export type Where = 'any' | 'online' | 'offline' | 'hybrid';

export const ORIGIN = 'https://unstop.com';

/** Items carry long HTML descriptions, so a page is kept small. */
export const PAGE_SIZE = 30;

/** One opportunity as the list shows it. Seconds since 1970 throughout. */
export interface Listing {
  readonly id: number;
  readonly kind: Kind;
  readonly title: string;
  readonly org: string;
  readonly url: string;
  readonly region: string;
  readonly city: string;
  readonly opens: number;
  readonly closes: number;
  /** 0 when Unstop does not say. */
  readonly teamMin: number;
  readonly teamMax: number;
}

/** One dated step after registering: a round, or an "important date" such as a result. */
export interface Stage {
  readonly id: string;
  readonly title: string;
  readonly start: number;
  readonly end: number;
}

/** What the page shows about one opportunity beyond the list: all plain text. */
export interface More {
  /** The start of the description, tags removed. */
  readonly about: string;
  readonly prizes: readonly { readonly rank: string; readonly what: string }[];
  readonly eligible: readonly string[];
  readonly skills: readonly string[];
  /** Plain facts such as "Work from home", "6 months", "2 openings". */
  readonly facts: readonly string[];
  /** True when Unstop says taking part costs money. */
  readonly entryFee: boolean;
}

export interface Detail {
  readonly title: string;
  readonly opens: number | undefined;
  readonly closes: number | undefined;
  readonly stages: readonly Stage[];
  readonly more: More;
}

/** Unstop writes `2027-02-04 23:09:06+05:30` in one place and ISO in the rest. */
export function seconds(text: unknown): number {
  if (typeof text !== 'string') return Number.NaN;
  return Date.parse(text.replace(/^(\d{4}-\d\d-\d\d) /, '$1T')) / 1000;
}

const words = (text: unknown, max: number): string =>
  typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, max) : '';

const count = (n: unknown): number => (typeof n === 'number' && n > 0 ? Math.floor(n) : 0);

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  bull: '•',
};

/** HTML to plain text. The result is only ever shown as text, never as markup. */
export function plain(html: unknown, max: number): string {
  if (typeof html !== 'string') return '';
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*li[^>]*>/gi, '\n• ')
    .replace(/<\s*(br|\/p|\/div|\/h[1-6]|\/li|\/ul|\/ol)[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#')) {
        const code =
          name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isInteger(code) && code > 0 && code < 0x110000
          ? String.fromCodePoint(code)
          : ' ';
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

const names = (list: unknown, key: string, max: number): string[] =>
  Array.isArray(list)
    ? list
        .map((x: unknown) => words((x as Record<string, unknown> | null)?.[key], 80))
        .filter((x) => x !== '')
        .slice(0, max)
    : [];

const MODES: Record<string, string> = {
  wfh: 'Work from home',
  in_office: 'In office',
  hybrid: 'Hybrid',
  field: 'Field work',
};
const TIMINGS: Record<string, string> = { full_time: 'Full time', part_time: 'Part time' };
const money = (cash: unknown, code: unknown): string => {
  const amount = typeof cash === 'number' && cash > 0 ? Math.floor(cash) : 0;
  if (amount === 0) return '';
  const c = typeof code === 'string' && /^[A-Z]{3}$/.test(code) ? code : '';
  return `${c} ${amount.toLocaleString('en-IN')}`.trim();
};

interface Registration {
  start_regn_dt?: string;
  end_regn_dt?: string;
  min_team_size?: number | null;
  max_team_size?: number | null;
}

interface RawListing {
  id?: number;
  title?: string;
  seo_url?: string;
  public_url?: string;
  region?: string;
  end_date?: string;
  organisation?: { name?: string } | null;
  address_with_country_logo?: { city?: string } | null;
  regnRequirements?: Registration | null;
}

/** Only addresses on Unstop itself are kept: the list is data from outside, not instructions. */
function addressOf(raw: RawListing): string | undefined {
  for (const candidate of [raw.seo_url, raw.public_url]) {
    if (typeof candidate !== 'string') continue;
    const absolute = candidate.startsWith('/') ? `${ORIGIN}${candidate}` : candidate;
    if (absolute.startsWith(`${ORIGIN}/`)) return absolute.slice(0, 500);
  }
  return undefined;
}

export function toListing(kind: Kind, raw: RawListing): Listing | undefined {
  const regn = raw.regnRequirements ?? {};
  const closes = seconds(regn.end_regn_dt ?? raw.end_date);
  const url = addressOf(raw);
  const title = words(raw.title, 200);
  if (typeof raw.id !== 'number' || title === '' || url === undefined || !Number.isFinite(closes)) {
    return undefined;
  }
  const opens = seconds(regn.start_regn_dt);
  return {
    id: raw.id,
    kind,
    title,
    org: words(raw.organisation?.name, 100),
    url,
    region: words(raw.region, 20),
    city: words(raw.address_with_country_logo?.city, 60),
    opens: Number.isFinite(opens) ? opens : closes,
    closes,
    teamMin: count(regn.min_team_size),
    teamMax: count(regn.max_team_size),
  };
}

export interface Query {
  readonly kind: Kind;
  readonly text: string;
  readonly openOnly: boolean;
  readonly where: Where;
  readonly page: number;
}

export interface Found {
  readonly items: Listing[];
  readonly total: number;
  readonly lastPage: number;
}

async function json<T>(ctx: ExtensionContext, url: string): Promise<T> {
  const response = await ctx.api.network.fetch(url);
  if (!response.ok) throw new Error(`Unstop answered ${String(response.status)}.`);
  try {
    return JSON.parse(await response.text()) as T;
  } catch {
    throw new Error('Unstop did not send what was expected.');
  }
}

/** One page of Unstop's public search. Search words and the place are filtered by Unstop. */
export async function search(ctx: ExtensionContext, q: Query): Promise<Found> {
  const url = new URL(`${ORIGIN}/api/public/opportunity/search-result`);
  url.searchParams.set('opportunity', q.kind);
  url.searchParams.set('per_page', String(PAGE_SIZE));
  url.searchParams.set('page', String(q.page));
  if (q.openOnly) url.searchParams.set('oppstatus', 'open');
  if (q.text.trim() !== '') url.searchParams.set('searchTerm', q.text.trim().slice(0, 100));
  if (q.where !== 'any') url.searchParams.set('region', q.where);
  const body = await json<{
    data?: { data?: RawListing[]; total?: number; last_page?: number };
  }>(ctx, url.href);
  const list = body.data?.data;
  if (!Array.isArray(list)) throw new Error('Unstop did not send a list.');
  const items = list.flatMap((raw) => toListing(q.kind, raw) ?? []);
  return {
    items,
    total: count(body.data?.total),
    lastPage: Math.max(1, count(body.data?.last_page)),
  };
}

interface RawDetail {
  data?: {
    competition?: {
      title?: string;
      details?: string;
      paid?: number | boolean;
      prizes?: { rank?: string; cash?: number; currencyCode?: string; others?: string }[];
      filters?: { name?: string; type?: string }[];
      skills?: { skill_name?: string; skill?: string }[];
      job_detail?: {
        type?: string;
        timing?: string;
        openings?: number;
        internship_duration?: string;
        paid_unpaid?: string;
      } | null;
      regnRequirements?: Registration | null;
      rounds?: {
        is_hidden?: number;
        is_inactive?: number;
        details?: { id?: number; title?: string; start_date?: string; end_date?: string }[];
      }[];
      datesToshow?: { id?: number; title?: string; important_date?: string }[];
    };
  };
}

/**
 * The dates of one opportunity you joined. Hidden rounds are Unstop's own bookkeeping ("Application
 * Screening" repeats the registration window; "Offer & Hire" carries a placeholder date), so they
 * are left out.
 */
export async function detail(ctx: ExtensionContext, id: number): Promise<Detail> {
  const body = await json<RawDetail>(
    ctx,
    `${ORIGIN}/api/public/competition/${String(Math.floor(id))}`,
  );
  const found = body.data?.competition;
  if (found === undefined) throw new Error('Unstop did not send that opportunity.');
  const stages: Stage[] = [];
  for (const round of found.rounds ?? []) {
    if (round.is_hidden === 1 || round.is_inactive === 1) continue;
    for (const d of round.details ?? []) {
      const start = seconds(d.start_date);
      const end = seconds(d.end_date);
      const title = words(d.title, 120);
      if (typeof d.id !== 'number' || title === '' || !Number.isFinite(start)) continue;
      stages.push({
        id: `r${String(d.id)}`,
        title,
        start,
        end: Number.isFinite(end) && end >= start ? end : start,
      });
    }
  }
  for (const d of found.datesToshow ?? []) {
    const at = seconds(d.important_date);
    const title = words(d.title, 120);
    if (typeof d.id !== 'number' || title === '' || !Number.isFinite(at)) continue;
    stages.push({ id: `d${String(d.id)}`, title, start: at, end: at });
  }
  stages.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const job = found.job_detail ?? undefined;
  const facts = [
    MODES[job?.type ?? ''],
    TIMINGS[job?.timing ?? ''],
    words(job?.internship_duration, 40),
    count(job?.openings) > 0
      ? `${String(count(job?.openings))} opening${count(job?.openings) === 1 ? '' : 's'}`
      : '',
    job?.paid_unpaid === 'unpaid' ? 'Unpaid' : '',
  ].filter((x): x is string => typeof x === 'string' && x !== '');
  const prizes = (found.prizes ?? [])
    .map((p) => ({
      rank: words(p.rank, 60),
      what: [money(p.cash, p.currencyCode), words(p.others, 120)]
        .filter((x) => x !== '')
        .join(' + '),
    }))
    .filter((p) => p.rank !== '' || p.what !== '')
    .slice(0, 8);
  const more: More = {
    about: plain(found.details, 1200),
    prizes,
    eligible: (found.filters ?? [])
      .filter((f) => f.type === 'eligible')
      .map((f) => words(f.name, 80))
      .filter((x) => x !== '')
      .slice(0, 12),
    skills: [...names(found.skills, 'skill_name', 12)].slice(0, 12),
    facts,
    entryFee: found.paid === 1 || found.paid === true,
  };
  const regn = found.regnRequirements ?? {};
  const opens = seconds(regn.start_regn_dt);
  const closes = seconds(regn.end_regn_dt);
  return {
    title: words(found.title, 200),
    opens: Number.isFinite(opens) ? opens : undefined,
    closes: Number.isFinite(closes) ? closes : undefined,
    stages,
    more,
  };
}
