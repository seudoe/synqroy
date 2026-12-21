import { createMockContext, type Mock } from 'synqroy/test';
import { afterEach, describe, expect, it } from 'vitest';
import { detail, search, seconds, toListing } from '../../src/unstop.js';

let mock: Mock | undefined;
afterEach(async () => {
  await mock?.host.dispose();
});

const raw = (over: object = {}): object => ({
  id: 7,
  title: '  Build   Something  ',
  seo_url: 'https://unstop.com/hackathons/build-7',
  region: 'offline',
  organisation: { name: 'Club' },
  address_with_country_logo: { city: 'Surat' },
  regnRequirements: {
    start_regn_dt: '2027-01-01T00:00:00+05:30',
    end_regn_dt: '2027-01-31T23:59:00+05:30',
    min_team_size: 2,
    max_team_size: 4,
  },
  ...over,
});

function host(body: unknown, url = 'https://unstop.com/api/public/*', status = 200) {
  mock = createMockContext({ network: { mocks: [{ url, body, status }] } });
  return mock;
}

describe('reading Unstop', () => {
  it('reads both date styles', () => {
    expect(seconds('2027-02-04 23:09:06+05:30')).toBe(seconds('2027-02-04T23:09:06+05:30'));
    expect(seconds('2027-01-31T23:59:00+05:30')).toBe(Date.UTC(2027, 0, 31, 18, 29) / 1000);
    expect(Number.isNaN(seconds(undefined))).toBe(true);
  });

  it('keeps the little that is needed, and tidies it', () => {
    expect(toListing('hackathons', raw())).toMatchObject({
      id: 7,
      kind: 'hackathons',
      title: 'Build Something',
      org: 'Club',
      city: 'Surat',
      teamMin: 2,
      teamMax: 4,
    });
  });

  it('drops what is unusable or points off Unstop', () => {
    expect(
      toListing('jobs', raw({ seo_url: 'https://evil.example/x', public_url: undefined })),
    ).toBe(undefined);
    expect(toListing('jobs', raw({ seo_url: undefined, public_url: '/jobs/x-7' }))?.url).toBe(
      'https://unstop.com/jobs/x-7',
    );
    expect(toListing('jobs', raw({ regnRequirements: null, end_date: undefined }))).toBe(undefined);
    expect(toListing('jobs', raw({ title: '   ' }))).toBe(undefined);
    expect(toListing('jobs', raw({ id: undefined }))).toBe(undefined);
    // No registration window: the end date closes it.
    expect(
      toListing('jobs', raw({ regnRequirements: null, end_date: '2027-03-01T00:00:00+00:00' })),
    ).toMatchObject({ closes: seconds('2027-03-01T00:00:00+00:00') });
  });

  it('asks Unstop for the page, words and place chosen', async () => {
    const t = host({ data: { data: [raw(), { id: 'bad' }], total: 61, last_page: 3 } });
    const found = await search(t.ctx, {
      kind: 'internships',
      text: ' design ',
      openOnly: true,
      where: 'online',
      page: 2,
    });
    expect(found).toMatchObject({ total: 61, lastPage: 3 });
    expect(found.items).toHaveLength(1);
    const url = new URL(t.host.network.requests[0]?.url ?? '');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      opportunity: 'internships',
      per_page: '30',
      page: '2',
      oppstatus: 'open',
      searchTerm: 'design',
      region: 'online',
    });
  });

  it('leaves out the filters it was not given', async () => {
    const t = host({ data: { data: [] } });
    const found = await search(t.ctx, {
      kind: 'jobs',
      text: '',
      openOnly: false,
      where: 'any',
      page: 1,
    });
    expect(found).toEqual({ items: [], total: 0, lastPage: 1 });
    const url = new URL(t.host.network.requests[0]?.url ?? '');
    expect([...url.searchParams.keys()].sort()).toEqual(['opportunity', 'page', 'per_page']);
  });

  it('says so when Unstop is down or sends something else', async () => {
    await expect(
      search(host({}, undefined, 503).ctx, {
        kind: 'jobs',
        text: '',
        openOnly: true,
        where: 'any',
        page: 1,
      }),
    ).rejects.toThrow('503');
    await expect(
      search(host('<html>', undefined).ctx, {
        kind: 'jobs',
        text: '',
        openOnly: true,
        where: 'any',
        page: 1,
      }),
    ).rejects.toThrow('did not send');
    await expect(
      search(host({ data: {} }).ctx, {
        kind: 'jobs',
        text: '',
        openOnly: true,
        where: 'any',
        page: 1,
      }),
    ).rejects.toThrow('did not send a list');
  });

  it('reads the rounds and dates, without the hidden ones', async () => {
    const round = (id: number, hidden: number, title: string, start: string, end: string) => ({
      is_hidden: hidden,
      is_inactive: 0,
      details: [{ id, title, start_date: start, end_date: end }],
    });
    const t = host({
      data: {
        competition: {
          title: 'Hack 7',
          regnRequirements: {
            start_regn_dt: '2027-01-01T00:00:00+00:00',
            end_regn_dt: '2027-01-31T00:00:00+00:00',
          },
          rounds: [
            round(
              1,
              1,
              'Application Screening',
              '2027-01-01T00:00:00+00:00',
              '2027-01-31T00:00:00+00:00',
            ),
            round(3, 0, 'Final', '2027-02-20T10:00:00+00:00', '2027-02-21T22:00:00+00:00'),
            round(2, 0, 'Round 1', '2027-01-05T00:00:00+00:00', '2027-01-06T00:00:00+00:00'),
            {
              is_hidden: 0,
              is_inactive: 1,
              details: [{ id: 9, title: 'Off', start_date: '2027-01-02T00:00:00Z' }],
            },
            {
              details: [
                { id: 5, title: 'No date' },
                { title: 'No id', start_date: '2027-01-02T00:00:00Z' },
              ],
            },
          ],
          datesToshow: [
            { id: 11, title: 'Shortlist', important_date: '2027-02-04 23:09:06+00:00' },
            { id: 12, title: '', important_date: '2027-02-05 00:00:00+00:00' },
          ],
        },
      },
    });
    const d = await detail(t.ctx, 7);
    expect(d.title).toBe('Hack 7');
    expect(d.closes).toBe(seconds('2027-01-31T00:00:00+00:00'));
    expect(d.stages.map((s) => s.title)).toEqual(['Round 1', 'Shortlist', 'Final']);
    expect(d.stages[2]?.id).toBe('r3');
    expect(new URL(t.host.network.requests[0]?.url ?? '').pathname).toBe(
      '/api/public/competition/7',
    );
  });

  it('refuses a detail that is not one', async () => {
    await expect(detail(host({ data: {} }).ctx, 7)).rejects.toThrow('did not send that');
  });
});
