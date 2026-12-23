/**
 * Linking Google Calendar for the desktop app's own sync. The system browser goes to Google by way of
 * this server, which holds the client secret, and comes back to a one-time address on the person's own
 * computer. The app swaps the ticket for its tokens and asks here to refresh them. Nothing is stored
 * on the server, and no Synqroy account is needed.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { secretToken } from '../auth.js';
import type { Deps } from '../deps.js';
import { ApiError, jsonBody, maxBody, type Env } from '../http.js';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Events on every calendar, and the list of calendars: no more than the sync needs. */
export const GCAL_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
] as const;
/** Reading mail, nothing else: the Gmail tab never sends, changes or deletes a message. */
export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'] as const;

type Service = 'calendar' | 'gmail';
const SCOPES: Record<Service, readonly string[]> = {
  calendar: GCAL_SCOPES,
  gmail: GMAIL_SCOPES,
};

/** The one permission each link cannot do without. */
const REQUIRED: Record<Service, string> = { calendar: GCAL_SCOPES[0], gmail: GMAIL_SCOPES[0] };

const START_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 2 * 60_000;
const MAX_TICKETS = 200;

interface Tokens {
  readonly refreshToken: string;
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly scope: string;
}

const page = (title: string, text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
  `<h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body>`;

type DepsUsed = Pick<Deps, 'config' | 'now' | 'limit'>;

export function gcalRoutes(deps: DepsUsed, fetcher: typeof fetch = fetch): Hono<Env> {
  const { config, now, limit } = deps;
  const app = new Hono<Env>();
  app.use('/gcal/*', maxBody(8 * 1024));
  const tickets = new Map<string, { tokens: Tokens; until: number }>();
  const callback = `${config.publicUrl}/v1/gcal/callback`;

  const configured = (): { id: string; secret: string } => {
    const id = config.GOOGLE_CLIENT_ID;
    const secret = config.GOOGLE_CLIENT_SECRET;
    if (id === undefined || secret === undefined) {
      throw new ApiError(503, 'GCAL_UNAVAILABLE', 'Google Calendar is not set up on this server.');
    }
    return { id, secret };
  };

  const sign = (data: string): string =>
    createHmac('sha256', config.secret).update(`gcal.${data}`).digest('base64url');

  /**
   * The browser's `state`: where the person's computer is listening and which Google service it is
   * for, signed so that neither can be changed.
   */
  const pack = (port: number, state: string, service: Service): string => {
    const body = `${String(port)}.${String(now() + START_TTL_MS)}.${state}.${service}`;
    return `${body}.${sign(body)}`;
  };
  const unpack = (value: string): { port: number; state: string; service: Service } | undefined => {
    const parts = value.split('.');
    if (parts.length !== 5) return undefined;
    const [port, until, state, service, signature] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (service !== 'calendar' && service !== 'gmail') return undefined;
    const given = Buffer.from(signature);
    const wanted = Buffer.from(sign(`${port}.${until}.${state}.${service}`));
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return undefined;
    if (Number(until) < now()) return undefined;
    return { port: Number(port), state, service };
  };

  const tokenCall = async (
    body: Record<string, string>,
  ): Promise<{ ok: boolean; json: Record<string, unknown> }> => {
    const { id, secret } = configured();
    let response: Response;
    try {
      response = await fetcher(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: id, client_secret: secret, ...body }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ApiError(502, 'GCAL_UNREACHABLE', 'Google could not be reached. Try again.');
    }
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: response.ok, json };
  };

  const purge = (): void => {
    const t = now();
    for (const [k, v] of tickets) if (v.until <= t) tickets.delete(k);
    while (tickets.size >= MAX_TICKETS) {
      const first = tickets.keys().next();
      if (first.done === true) break;
      tickets.delete(first.value);
    }
  };

  app.get('/gcal/start', (c) => {
    limit(`gcal-start:${c.req.header('x-forwarded-for') ?? 'local'}`, 30, 60_000);
    const q = z
      .object({
        // 0 is the web app, which the browser comes back to on this same server.
        port: z.coerce
          .number()
          .int()
          .refine((n) => n === 0 || (n >= 1024 && n <= 65535)),
        state: z.string().regex(/^[A-Za-z0-9_-]{8,200}$/),
        service: z.enum(['calendar', 'gmail']).default('calendar'),
      })
      .safeParse(c.req.query());
    if (!q.success) throw new ApiError(400, 'VALIDATION', 'This link is not valid.');
    const { id } = configured();
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('client_id', id);
    url.searchParams.set('redirect_uri', callback);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SCOPES[q.data.service].join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('state', pack(q.data.port, q.data.state, q.data.service));
    return c.redirect(url.toString(), 302);
  });

  app.get('/gcal/callback', async (c) => {
    const back = unpack(c.req.query('state') ?? '');
    if (back === undefined) {
      return c.html(page('This link has expired', 'Go back to Synqroy and connect again.'), 400);
    }
    const home =
      back.port === 0
        ? new URL('/gcal/return', config.publicUrl)
        : new URL(`http://127.0.0.1:${String(back.port)}/callback`);
    home.searchParams.set('state', back.state);
    home.searchParams.set('service', back.service);
    const code = c.req.query('code');
    if (c.req.query('error') !== undefined || code === undefined) {
      home.searchParams.set('error', 'denied');
      return c.redirect(home.toString(), 302);
    }
    const reply = await tokenCall({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callback,
    });
    const json = reply.json;
    const refreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : '';
    const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
    const scope = typeof json.scope === 'string' ? json.scope : '';
    if (!reply.ok || refreshToken === '' || accessToken === '') {
      home.searchParams.set('error', 'failed');
      return c.redirect(home.toString(), 302);
    }
    // Google lets people untick what was asked for; without the first one there is nothing to do.
    if (!scope.split(' ').includes(REQUIRED[back.service])) {
      home.searchParams.set('error', 'scope');
      return c.redirect(home.toString(), 302);
    }
    purge();
    const ticket = secretToken();
    tickets.set(ticket, {
      tokens: {
        refreshToken,
        accessToken,
        expiresIn: typeof json.expires_in === 'number' ? json.expires_in : 3600,
        scope,
      },
      until: now() + TICKET_TTL_MS,
    });
    home.searchParams.set('ticket', ticket);
    return c.redirect(home.toString(), 302);
  });

  app.post('/gcal/claim', async (c) => {
    limit(`gcal-claim:${c.req.header('x-forwarded-for') ?? 'local'}`, 30, 60_000);
    const b = await jsonBody(c, z.object({ ticket: z.string().min(20).max(100) }));
    const found = tickets.get(b.ticket);
    tickets.delete(b.ticket);
    if (found === undefined || found.until < now()) {
      throw new ApiError(400, 'GCAL_TICKET', 'This sign-in expired. Connect again from the app.');
    }
    return c.json(found.tokens);
  });

  app.post('/gcal/refresh', async (c) => {
    limit(`gcal-refresh:${c.req.header('x-forwarded-for') ?? 'local'}`, 120, 60_000);
    const b = await jsonBody(c, z.object({ refreshToken: z.string().min(10).max(500) }));
    const reply = await tokenCall({ grant_type: 'refresh_token', refresh_token: b.refreshToken });
    const accessToken = typeof reply.json.access_token === 'string' ? reply.json.access_token : '';
    if (!reply.ok || accessToken === '') {
      if (reply.json.error === 'invalid_grant') {
        throw new ApiError(
          400,
          'GCAL_REVOKED',
          'Google no longer accepts this link. Connect again from the app.',
        );
      }
      throw new ApiError(502, 'GCAL_REFUSED', 'Google did not give a new key. Try again later.');
    }
    return c.json({
      accessToken,
      expiresIn: typeof reply.json.expires_in === 'number' ? reply.json.expires_in : 3600,
    });
  });

  return app;
}
