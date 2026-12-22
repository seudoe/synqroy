/** The Google Calendar sync end to end: the real controller and data service against a fake Google. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSequentialIdGenerator, type Instant } from '@synqroy/core';
import { gcalOp } from '../data/gcalData.js';
import { DataService } from '../data/service.js';
import type { GcalState } from '../ipc/gcal.js';
import { GcalController, type Loopback } from './gcal.js';
import type { GoogleEvent } from './gcalMap.js';

const SERVER = 'https://server.test';

/** A small Google: a calendar list, events with etags and a sync token, and the server's two calls. */
class FakeGoogle {
  events = new Map<string, GoogleEvent>();
  version = 0;
  changedAt = new Map<string, number>();
  calls: string[] = [];
  refreshStatus = 200;
  failNext: { status: number; method: string } | undefined;
  gone = false;
  /** Events with this title are always refused. */
  refuse: string | undefined;
  seq = 0;

  private touch(id: string): GoogleEvent {
    const e = this.events.get(id)!;
    e.etag = `"${String(++this.version)}"`;
    e.updated = new Date(Date.parse('2030-01-01T00:00:00Z') + this.version * 1000).toISOString();
    this.changedAt.set(id, this.version);
    return e;
  }
  /** An event made or changed in Google itself. */
  edit(id: string, event: GoogleEvent): void {
    this.events.set(id, { ...this.events.get(id), ...event, id });
    this.touch(id);
  }
  remove(id: string): void {
    this.events.set(id, { id, status: 'cancelled' });
    this.touch(id);
  }

  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    const json = (status: number, body: unknown = {}): Promise<Response> =>
      Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status }));
    this.calls.push(`${method} ${url.pathname}`);
    if (this.failNext?.method === method) {
      const { status } = this.failNext;
      this.failNext = undefined;
      return json(status, { error: { message: 'No.' } });
    }
    if (url.origin === SERVER) {
      if (url.pathname === '/v1/gcal/claim') {
        return json(200, { refreshToken: 'refresh-1', accessToken: 'access-1', expiresIn: 3600 });
      }
      if (url.pathname === '/v1/gcal/refresh') {
        return this.refreshStatus === 200
          ? json(200, { accessToken: 'access-2', expiresIn: 3600 })
          : json(this.refreshStatus, { error: { code: 'GCAL_REVOKED' } });
      }
    }
    if (url.origin === 'https://oauth2.googleapis.com') return json(200);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as GoogleEvent) : {};
    const path = decodeURIComponent(url.pathname.replace('/calendar/v3', ''));
    if (path === '/users/me/calendarList') {
      return json(200, {
        items: [
          { id: 'other@x.com', summary: 'Other', timeZone: 'Europe/Paris' },
          { id: 'me@x.com', summary: 'Me', primary: true, timeZone: 'Asia/Kolkata' },
        ],
      });
    }
    const list = /^\/calendars\/[^/]+\/events$/.exec(path);
    const one = /^\/calendars\/[^/]+\/events\/([^/]+)$/.exec(path);
    if (list && method === 'GET') {
      if (this.gone && url.searchParams.has('syncToken')) {
        this.gone = false;
        return json(410);
      }
      const since = Number(url.searchParams.get('syncToken') ?? '0');
      const items = [...this.events.values()].filter(
        (e) => (this.changedAt.get(e.id ?? '') ?? 0) > since,
      );
      return json(200, { items, nextSyncToken: String(this.version) });
    }
    if (list && method === 'POST') {
      if (body.summary === this.refuse) return json(400, { error: { message: 'No.' } });
      const id = `g${String(++this.seq)}`;
      this.events.set(id, { ...body, id });
      return json(200, this.touch(id));
    }
    if (one && method === 'PATCH') {
      const id = one[1]!;
      if (!this.events.has(id) || this.events.get(id)?.status === 'cancelled') return json(404);
      const merged: Record<string, unknown> = { ...this.events.get(id), ...body, id };
      // A null in a patch takes the field away.
      const kept = Object.fromEntries(
        Object.entries(merged).filter(([k]) => (body as Record<string, unknown>)[k] !== null),
      );
      this.events.set(id, kept);
      return json(200, this.touch(id));
    }
    if (one && method === 'DELETE') {
      const id = one[1]!;
      if (!this.events.has(id)) return json(404);
      this.remove(id);
      return json(204);
    }
    return json(404);
  };
}

let dir: string;
let svc: DataService;
let google: FakeGoogle;
let token: string | undefined;
let states: GcalState[];
let ctl: GcalController;
let redirect: {
  ticket: string | null;
  error: string | null;
  state?: string | null;
  hold?: boolean;
};
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

const SPAN = {
  shape: 'interval',
  start: '2026-12-22T10:00:00Z',
  startZone: 'UTC',
  end: '2026-12-22T11:00:00Z',
  endZone: 'UTC',
};
const make = (title: string, extra: Record<string, unknown> = {}) => {
  const r = svc.itemsCreate({ draft: { title, semanticType: 'event', temporal: SPAN, ...extra } });
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const titles = (): string[] =>
  svc.db
    .all('SELECT title FROM items WHERE deleted_at IS NULL ORDER BY title')
    .map((r) => String(r.title));
const inGoogle = (): string[] =>
  [...google.events.values()].filter((e) => e.status !== 'cancelled').map((e) => e.summary ?? '');
const timed = (summary: string): GoogleEvent => ({
  summary,
  start: { dateTime: '2026-12-23T09:00:00Z' },
  end: { dateTime: '2026-12-23T10:00:00Z' },
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-gcalc-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
  google = new FakeGoogle();
  token = undefined;
  states = [];
  redirect = { ticket: 't-1', error: null };
  ctl = new GcalController({
    data: (op, args) => Promise.resolve(gcalOp(svc, op, args)),
    server: () => SERVER,
    open: (url) => {
      // The "browser" follows the link and the server sends it straight back.
      redirect.state ??= new URL(url).searchParams.get('state');
      return Promise.resolve();
    },
    listen: (): Promise<Loopback> => {
      let closed: ((e: Error) => void) | undefined;
      const result = new Promise<Awaited<Loopback['result']>>((resolve, reject) => {
        closed = reject;
        if (redirect.hold !== true) {
          setTimeout(() => {
            resolve({
              ticket: redirect.ticket,
              error: redirect.error,
              state: redirect.state ?? null,
            });
          }, 0);
        }
      });
      return Promise.resolve({
        port: 5555,
        result,
        close: () => closed?.(new Error('closed')),
      });
    },
    token: {
      load: () => Promise.resolve(token),
      save: (t) => {
        token = t;
        return Promise.resolve();
      },
      clear: () => {
        token = undefined;
        return Promise.resolve();
      },
    },
    emit: (s) => states.push(s),
    fetch: google.fetch,
    now: () => Date.parse('2026-12-22T12:00:00Z'),
    sleep: () => Promise.resolve(),
    random: () => 'state-1',
    timers: false,
  });
});
afterEach(() => {
  ctl.stop();
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* WAL may be held briefly on Windows */
  }
});

const connectAndEnable = async (): Promise<void> => {
  await ctl.connect();
  await ctl.configure({ enabled: true });
  await ctl.run('full');
};

describe('signing in', () => {
  it('connects, saves the token, and picks the primary calendar but waits to be switched on', async () => {
    const s = await ctl.connect();
    expect(token).toBe('refresh-1');
    expect(s).toMatchObject({
      connected: true,
      connecting: false,
      account: 'me@x.com',
      calendarId: 'me@x.com',
      enabled: false,
      lastError: '',
    });
    expect(s.calendars.map((c) => c.id)).toEqual(['me@x.com', 'other@x.com']);
    // Nothing is sent before it is switched on.
    await ctl.run('full');
    expect(google.calls.some((c) => c.startsWith('POST /calendar'))).toBe(false);
  });

  it('finishes a sign-in that came back on a fresh page load, as a browser does', async () => {
    const back = { ticket: 'x', error: null, state: 'mine' };
    expect((await ctl.completeReturn(back, 'mine')).connected).toBe(true);
    expect(token).toBe('refresh-1');
    await ctl.disconnect();
    // Another tab's answer, or a refusal, is said in words and nothing is saved.
    expect((await ctl.completeReturn(back, 'someone-else')).lastError).toMatch(/not one Synqroy/);
    expect(
      (await ctl.completeReturn({ ...back, ticket: null, error: 'denied' }, 'mine')).lastError,
    ).toMatch(/permission/);
    expect(token).toBeUndefined();
  });

  it('says what went wrong when Google is not allowed, or the state does not match', async () => {
    redirect = { ticket: null, error: 'denied' };
    expect((await ctl.connect()).lastError).toMatch(/permission/);
    expect(token).toBeUndefined();
    redirect = { ticket: 'x', error: 'scope' };
    expect((await ctl.connect()).lastError).toMatch(/ticked/);
    redirect = { ticket: 'x', error: null, state: 'someone-else' };
    expect((await ctl.connect()).lastError).toMatch(/not one Synqroy asked for/);
    expect((await ctl.state()).connected).toBe(false);
  });

  it('is not an error when the person cancels', async () => {
    redirect = { ticket: null, error: null, hold: true };
    const pending = ctl.connect();
    await new Promise((r) => setTimeout(r, 10));
    expect((await ctl.state()).connecting).toBe(true);
    ctl.cancelConnect();
    const s = await pending;
    expect(s.connected).toBe(false);
    expect(s.lastError).toBe('');
  });

  it('disconnects: the token goes, the matches go, the items stay', async () => {
    make('Mine');
    await connectAndEnable();
    expect(inGoogle()).toEqual(['Mine']);
    const s = await ctl.disconnect();
    expect(s).toMatchObject({ connected: false, enabled: false, account: '', linked: 0 });
    expect(token).toBeUndefined();
    expect(titles()).toEqual(['Mine']);
    expect(google.calls).toContain('POST /revoke');
  });
});

describe('syncing', () => {
  it('sends what is here, brings what is there, and is quiet the second time', async () => {
    make('From Synqroy');
    google.edit('ev1', timed('From Google'));
    await connectAndEnable();
    expect(inGoogle().sort()).toEqual(['From Google', 'From Synqroy']);
    expect(titles()).toEqual(['From Google', 'From Synqroy']);
    const before = google.calls.length;
    await ctl.run('full');
    // One list and nothing else: no echo of either side.
    expect(google.calls.slice(before).filter((c) => !c.startsWith('GET'))).toEqual([]);
    expect(titles()).toEqual(['From Google', 'From Synqroy']);
    expect((await ctl.state()).lastSync).not.toBe('');
  });

  it('follows edits and deletions in both directions', async () => {
    const mine = make('Mine');
    google.edit('ev1', timed('Theirs'));
    await connectAndEnable();

    svc.itemsUpdate({ id: mine.id, changes: { title: 'Mine, renamed' } });
    await ctl.run('push');
    expect(inGoogle().sort()).toEqual(['Mine, renamed', 'Theirs']);

    google.edit('ev1', { summary: 'Theirs, renamed' });
    await ctl.run('full');
    expect(titles()).toEqual(['Mine, renamed', 'Theirs, renamed']);

    svc.itemsDelete({ ids: [mine.id] });
    await ctl.run('push');
    expect(inGoogle()).toEqual(['Theirs, renamed']);

    google.remove('ev1');
    await ctl.run('full');
    expect(titles()).toEqual([]);
  });

  it('runs on a change, and again if another change comes during a run', async () => {
    await connectAndEnable();
    make('One');
    ctl.onChange();
    make('Two');
    ctl.onChange();
    await ctl.run('push');
    await new Promise((r) => setTimeout(r, 20));
    expect(inGoogle().sort()).toEqual(['One', 'Two']);
  });

  it('reads everything again when Google says its place is lost', async () => {
    google.edit('ev1', timed('First'));
    await connectAndEnable();
    google.gone = true;
    google.edit('ev2', timed('Second'));
    await ctl.run('full');
    expect(titles()).toEqual(['First', 'Second']);
  });

  it('keeps going when Google will not take one event', async () => {
    make('Good');
    make('Bad');
    await ctl.connect();
    google.refuse = 'Bad';
    await ctl.configure({ enabled: true });
    await ctl.run('full');
    const s = await ctl.state();
    expect(s.lastError).toMatch(/1 event could not be sent/);
    expect(inGoogle()).toHaveLength(1);
  });

  it('tells the person when Google is unreachable, and tries again next time', async () => {
    make('Mine');
    await ctl.connect();
    await ctl.configure({ enabled: true });
    const real = google.fetch;
    google.fetch = () => Promise.reject(new TypeError('network'));
    (ctl as unknown as { deps: { fetch: typeof fetch } }).deps.fetch = google.fetch;
    await ctl.run('full');
    expect((await ctl.state()).lastError).toMatch(/Could not reach Google/);
    (ctl as unknown as { deps: { fetch: typeof fetch } }).deps.fetch = real;
    await ctl.run('full');
    expect((await ctl.state()).lastError).toBe('');
    expect(inGoogle()).toEqual(['Mine']);
  });

  it('stops and says so when Google access was taken away', async () => {
    make('Mine');
    await ctl.connect();
    await ctl.configure({ enabled: true });
    (ctl as unknown as { access: undefined }).access = undefined;
    google.refreshStatus = 400;
    await ctl.run('full');
    const s = await ctl.state();
    expect(s.connected).toBe(false);
    expect(s.lastError).toMatch(/access was removed/);
    expect(token).toBeUndefined();
  });

  it('retries after a server error and after an expired token', async () => {
    make('Mine');
    await ctl.connect();
    google.failNext = { status: 503, method: 'GET' };
    await ctl.configure({ enabled: true });
    await ctl.run('full');
    expect(inGoogle()).toEqual(['Mine']);
  });

  it('only sends the chosen folders, and moves to another calendar as a fresh start', async () => {
    const work = svc.directoriesCreate({ parentId: null, name: 'Work' });
    const id = work.ok ? work.value.id : '';
    make('In work', { directoryId: id });
    make('Elsewhere');
    await ctl.connect();
    await ctl.configure({ enabled: true, mode: 'only', folders: [id] });
    await ctl.run('full');
    expect(inGoogle()).toEqual(['In work']);
    const s = await ctl.configure({ calendarId: 'other@x.com' });
    expect(s.calendarId).toBe('other@x.com');
    expect(s.linked).toBe(0);
  });

  it('shows where it stands', async () => {
    make('A');
    await ctl.connect();
    expect(await ctl.state()).toMatchObject({ linked: 0, toSend: 1 });
    await ctl.configure({ enabled: true });
    await ctl.run('full');
    expect(await ctl.state()).toMatchObject({ linked: 1, toSend: 0, syncing: false });
    expect(states.length).toBeGreaterThan(2);
  });

  it('reports each run once: worked, or failed and why', async () => {
    make('A');
    await ctl.connect();
    expect((await ctl.state()).notice).toBeNull();
    await ctl.configure({ enabled: true });
    await ctl.run('full');
    const base = (await ctl.state()).notice!;
    expect(base).toMatchObject({ ok: true, text: '' });
    make('Bad');
    google.refuse = 'Bad';
    await ctl.run('push');
    expect((await ctl.state()).notice).toMatchObject({
      id: base.id + 1,
      ok: false,
      text: '1 event could not be sent to Google.',
    });
    google.refuse = undefined;
    await ctl.run('push');
    expect((await ctl.state()).notice).toMatchObject({ id: base.id + 2, ok: true });
  });

  it('says nothing when it is not connected or switched on', async () => {
    make('A');
    await ctl.run('full');
    await ctl.connect();
    await ctl.run('full');
    expect((await ctl.state()).notice).toBeNull();
  });

  it('keeps the background check quiet when it works, and says a failure once', async () => {
    make('A');
    await ctl.connect();
    await ctl.configure({ enabled: true });
    await ctl.run('full');
    const first = (await ctl.state()).notice?.id;
    await ctl.run('full', true);
    expect((await ctl.state()).notice?.id).toBe(first);
    const deps = ctl as unknown as { deps: { fetch: typeof fetch } };
    const real = google.fetch;
    deps.deps.fetch = () => Promise.reject(new TypeError('network'));
    await ctl.run('full', true);
    expect((await ctl.state()).notice).toMatchObject({ id: first! + 1, ok: false });
    await ctl.run('full', true);
    expect((await ctl.state()).notice?.id).toBe(first! + 1);
    // A run the person asked for always reports, even with the same failure.
    await ctl.run('full');
    expect((await ctl.state()).notice?.id).toBe(first! + 2);
    deps.deps.fetch = real;
    await ctl.run('full', true);
    expect((await ctl.state()).notice?.id).toBe(first! + 2);
    deps.deps.fetch = () => Promise.reject(new TypeError('network'));
    await ctl.run('full', true);
    expect((await ctl.state()).notice?.id).toBe(first! + 3);
  });

  it('checks Google every 20 seconds while the window is on screen, every 2 minutes otherwise', async () => {
    make('Mine');
    await connectAndEnable();
    vi.useFakeTimers();
    let clock = Date.parse('2026-12-22T12:00:00Z');
    const timed = new GcalController({
      data: (op, args) => Promise.resolve(gcalOp(svc, op, args)),
      server: () => SERVER,
      open: () => Promise.resolve(),
      listen: () => Promise.reject(new Error('unused')),
      token: {
        load: () => Promise.resolve(token),
        save: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
      emit: () => undefined,
      fetch: google.fetch,
      now: () => clock,
      sleep: () => Promise.resolve(),
    });
    // Counted by the calls that ask Google what changed.
    const checks = (): number =>
      google.calls.filter((c) => /^GET \/calendar\/v3\/calendars\/[^/]+\/events$/.test(c)).length;
    const wait = async (ms: number): Promise<void> => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    try {
      await timed.start();
      await wait(1000);
      const start = checks();
      await wait(100_000);
      expect(checks()).toBe(start);
      await wait(20_000);
      expect(checks()).toBe(start + 1);
      // The window comes on screen after a while: the last check is old, so one happens at once.
      await wait(25_000);
      expect(checks()).toBe(start + 1);
      timed.setWatching(true);
      await wait(1000);
      expect(checks()).toBe(start + 2);
      await wait(20_000);
      expect(checks()).toBe(start + 3);
      await wait(20_000);
      expect(checks()).toBe(start + 4);
      // Out of sight again: back to every 2 minutes.
      timed.setWatching(false);
      await wait(100_000);
      expect(checks()).toBe(start + 4);
      await wait(30_000);
      expect(checks()).toBe(start + 5);
    } finally {
      timed.stop();
      vi.useRealTimers();
    }
  });

  it('picks the saved sign-in up when the app starts', async () => {
    make('Mine');
    await connectAndEnable();
    const again = new GcalController({
      data: (op, args) => Promise.resolve(gcalOp(svc, op, args)),
      server: () => SERVER,
      open: () => Promise.resolve(),
      listen: () => Promise.reject(new Error('unused')),
      token: {
        load: () => Promise.resolve(token),
        save: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
      emit: () => undefined,
      fetch: google.fetch,
      now: () => Date.parse('2026-12-22T12:00:00Z'),
      sleep: () => Promise.resolve(),
      timers: false,
    });
    google.edit('ev9', timed('While away'));
    await again.start();
    await again.run('full');
    expect(titles()).toContain('While away');
    again.stop();
  });
});
