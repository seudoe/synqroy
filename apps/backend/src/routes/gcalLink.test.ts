import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Config } from '../config.js';
import { ApiError, rateLimiter, type Env } from '../http.js';
import { gcalRoutes, GCAL_SCOPES, GMAIL_SCOPES } from './gcalLink.js';

const STATE = 'state_abcdefgh';

function build(opts: { configured?: boolean; reply?: () => Response } = {}) {
  let clock = 1_000_000;
  const calls: { url: string; body: URLSearchParams }[] = [];
  const config = {
    publicUrl: 'https://s.test',
    secret: 'x'.repeat(40),
    ...(opts.configured === false
      ? {}
      : { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret' }),
  } as unknown as Config;
  const fetcher = ((url: string, init: RequestInit) => {
    calls.push({ url, body: init.body as URLSearchParams });
    return Promise.resolve(
      opts.reply?.() ??
        Response.json({
          access_token: 'at',
          refresh_token: 'rt-refresh-token',
          expires_in: 3599,
          scope: GCAL_SCOPES.join(' '),
        }),
    );
  }) as unknown as typeof fetch;
  const now = () => clock;
  const app = new Hono<Env>();
  app.onError((e, c) =>
    e instanceof ApiError
      ? c.json({ error: { code: e.code } }, e.status)
      : c.json({ error: { code: 'INTERNAL' } }, 500),
  );
  app.route('/v1', gcalRoutes({ config, now, limit: rateLimiter(now) }, fetcher));
  return { app, calls, advance: (ms: number) => (clock += ms) };
}

/** Starts a link and returns the `state` Google would hand back. */
async function started(t: ReturnType<typeof build>, port = 40123): Promise<string> {
  const r = await t.app.request(`/v1/gcal/start?port=${String(port)}&state=${STATE}`);
  expect(r.status).toBe(302);
  return new URL(r.headers.get('location') ?? '').searchParams.get('state') ?? '';
}

describe('linking Google Calendar', () => {
  it('sends the browser to Google with the right client, scopes and a way back', async () => {
    const t = build();
    const r = await t.app.request(`/v1/gcal/start?port=40123&state=${STATE}`);
    const to = new URL(r.headers.get('location') ?? '');
    expect(to.origin + to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(to.searchParams.get('client_id')).toBe('cid');
    expect(to.searchParams.get('redirect_uri')).toBe('https://s.test/v1/gcal/callback');
    expect(to.searchParams.get('scope')).toBe(GCAL_SCOPES.join(' '));
    expect(to.searchParams.get('access_type')).toBe('offline');
    expect(to.searchParams.get('prompt')).toBe('consent');
    // Nothing secret is in the address.
    expect(to.toString()).not.toContain('csecret');
  });

  it('asks only to read mail for Gmail, and says which service the way back is for', async () => {
    const t = build({
      reply: () =>
        Response.json({
          access_token: 'at',
          refresh_token: 'rt-refresh-token',
          scope: GMAIL_SCOPES.join(' '),
        }),
    });
    const r = await t.app.request(`/v1/gcal/start?port=40123&state=${STATE}&service=gmail`);
    const to = new URL(r.headers.get('location') ?? '');
    expect(to.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
    const back = await t.app.request(
      `/v1/gcal/callback?code=abc&state=${encodeURIComponent(to.searchParams.get('state') ?? '')}`,
    );
    const home = new URL(back.headers.get('location') ?? '');
    expect(home.searchParams.get('service')).toBe('gmail');
    expect(home.searchParams.get('ticket')?.length).toBeGreaterThan(20);
    // The calendar permission is not enough for a mail link, nor the other way round.
    const wrong = build();
    const s2 = await wrong.app.request(`/v1/gcal/start?port=40123&state=${STATE}&service=gmail`);
    const state = new URL(s2.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const refused = await wrong.app.request(
      `/v1/gcal/callback?code=abc&state=${encodeURIComponent(state)}`,
    );
    expect(new URL(refused.headers.get('location') ?? '').searchParams.get('error')).toBe('scope');
    expect(
      (await t.app.request(`/v1/gcal/start?port=40123&state=${STATE}&service=drive`)).status,
    ).toBe(400);
  });

  it('refuses a bad port, a bad state, and a server without Google set up', async () => {
    const t = build();
    expect((await t.app.request(`/v1/gcal/start?port=80&state=${STATE}`)).status).toBe(400);
    expect((await t.app.request('/v1/gcal/start?port=40123&state=short')).status).toBe(400);
    const bare = build({ configured: false });
    expect((await bare.app.request(`/v1/gcal/start?port=40123&state=${STATE}`)).status).toBe(503);
  });

  it('returns to the computer with a ticket that is worth tokens exactly once', async () => {
    const t = build();
    const state = await started(t);
    const r = await t.app.request(`/v1/gcal/callback?code=abc&state=${encodeURIComponent(state)}`);
    const home = new URL(r.headers.get('location') ?? '');
    expect(home.origin + home.pathname).toBe('http://127.0.0.1:40123/callback');
    expect(home.searchParams.get('state')).toBe(STATE);
    const ticket = home.searchParams.get('ticket') ?? '';
    // The server, not the app, spends the code, with the secret.
    expect(t.calls[0]?.body.get('client_secret')).toBe('csecret');
    expect(t.calls[0]?.body.get('code')).toBe('abc');

    const claim = async (): Promise<Response> =>
      t.app.request('/v1/gcal/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
    const first = await claim();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      refreshToken: 'rt-refresh-token',
      accessToken: 'at',
    });
    expect((await claim()).status).toBe(400);
  });

  it('returns the web app to its own page on this server, never anywhere else', async () => {
    const t = build();
    const state = await started(t, 0);
    const r = await t.app.request(`/v1/gcal/callback?code=abc&state=${encodeURIComponent(state)}`);
    const home = new URL(r.headers.get('location') ?? '');
    expect(home.origin + home.pathname).toBe('https://s.test/gcal/return');
    expect(home.searchParams.get('state')).toBe(STATE);
    expect(home.searchParams.get('ticket')?.length).toBeGreaterThan(20);
  });

  it('does not accept a changed or old state', async () => {
    const t = build();
    const state = await started(t);
    const forged = state.replace('40123', '40999');
    expect(
      (await t.app.request(`/v1/gcal/callback?code=a&state=${encodeURIComponent(forged)}`)).status,
    ).toBe(400);
    t.advance(11 * 60_000);
    expect(
      (await t.app.request(`/v1/gcal/callback?code=a&state=${encodeURIComponent(state)}`)).status,
    ).toBe(400);
    expect(t.calls).toHaveLength(0);
  });

  it('says so when the person refuses, or leaves out the calendar permission', async () => {
    const t = build();
    const state = await started(t);
    const denied = await t.app.request(
      `/v1/gcal/callback?error=access_denied&state=${encodeURIComponent(state)}`,
    );
    expect(new URL(denied.headers.get('location') ?? '').searchParams.get('error')).toBe('denied');

    const narrow = build({
      reply: () =>
        Response.json({ access_token: 'at', refresh_token: 'rt-refresh-token', scope: 'openid' }),
    });
    const s2 = await started(narrow);
    const r = await narrow.app.request(`/v1/gcal/callback?code=a&state=${encodeURIComponent(s2)}`);
    expect(new URL(r.headers.get('location') ?? '').searchParams.get('error')).toBe('scope');
  });

  it('refreshes a key, and reports a link Google no longer accepts', async () => {
    const t = build({ reply: () => Response.json({ access_token: 'new', expires_in: 1800 }) });
    const ok = await t.app.request('/v1/gcal/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'rt-refresh-token' }),
    });
    expect(await ok.json()).toEqual({ accessToken: 'new', expiresIn: 1800 });
    expect(t.calls[0]?.body.get('grant_type')).toBe('refresh_token');

    const gone = build({ reply: () => Response.json({ error: 'invalid_grant' }, { status: 400 }) });
    const r = await gone.app.request('/v1/gcal/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'rt-refresh-token' }),
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: { code: 'GCAL_REVOKED' } });
  });
});
