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

export interface Detail {
  readonly title: string;
  readonly opens: number | undefined;
  readonly closes: number | undefined;
  readonly stages: readonly Stage[];
}

/** Unstop writes `2027-02-04 23:09:06+05:30` in one place and ISO in the rest. */
export function seconds(text: unknown): number {
  if (typeof text !== 'string') return Number.NaN;
  return Date.parse(text.replace(/^(\d{4}-\d\d-\d\d) /, '$1T')) / 1000;
}

const words = (text: unknown, max: number): string =>
  typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, max) : '';

const count = (n: unknown): number => (typeof n === 'number' && n > 0 ? Math.floor(n) : 0);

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
  const regn = found.regnRequirements ?? {};
  const opens = seconds(regn.start_regn_dt);
  const closes = seconds(regn.end_regn_dt);
  return {
    title: words(found.title, 200),
    opens: Number.isFinite(opens) ? opens : undefined,
    closes: Number.isFinite(closes) ? closes : undefined,
    stages,
  };
}
