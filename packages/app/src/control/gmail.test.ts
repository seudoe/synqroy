/** Gmail end to end: the real controller and data service against a fake Gmail and a fake AI. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@synqroy/api-client';
import { createSequentialIdGenerator, type Instant } from '@synqroy/core';
import { gmailOp } from '../data/gmailData.js';
import { DataService } from '../data/service.js';
import type { GmailState } from '../ipc/gmail.js';
import type { Loopback } from './gcal.js';
import { GmailController } from './gmail.js';
import type { GmailMessage } from './gmailMime.js';

const SERVER = 'https://server.test';
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');

interface Spec {
  id: string;
  labels?: string[];
  from?: string;
  subject?: string;
  text?: string;
  ics?: string;
  html?: string;
  list?: boolean;
}

const build = (m: Spec): GmailMessage => ({
  id: m.id,
  threadId: `th-${m.id}`,
  labelIds: m.labels ?? ['INBOX', 'CATEGORY_PERSONAL'],
  internalDate: String(Date.parse('2026-12-22T08:00:00Z')),
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'From', value: m.from ?? 'Ann <ann@example.com>' },
      { name: 'Subject', value: m.subject ?? 'Hello' },
      ...(m.list === true ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x.y>' }] : []),
    ],
    parts: [
      ...(m.text === undefined ? [] : [{ mimeType: 'text/plain', body: { data: b64(m.text) } }]),
      ...(m.html === undefined ? [] : [{ mimeType: 'text/html', body: { data: b64(m.html) } }]),
      ...(m.ics === undefined ? [] : [{ mimeType: 'text/calendar', body: { data: b64(m.ics) } }]),
    ],
  },
});

const ics = (uid: string, summary: string, start: string, method = 'REQUEST'): string =>
  [
    'BEGIN:VCALENDAR',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    `DTSTART:${start}`,
    'DTEND:20261230T110000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

/** A small Gmail: a mailbox, a history, and the server's two calls. */
class FakeGmail {
  messages = new Map<string, GmailMessage>();
  /** Message ids that arrived after the history id, in order. */
  arrivals: string[] = [];
  history = 100;
  calls: string[] = [];
  historyGone = false;
  fetched: string[] = [];

  add(m: Spec): void {
    this.messages.set(m.id, build(m));
    this.arrivals.push(m.id);
    this.history++;
  }

  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const json = (status: number, body: unknown = {}): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    this.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.origin === SERVER) {
      if (url.pathname === '/v1/gcal/claim') {
        return json(200, { refreshToken: 'refresh-1', accessToken: 'access-1', expiresIn: 3600 });
      }
      if (url.pathname === '/v1/gcal/refresh') {
        return json(200, { accessToken: 'access-2', expiresIn: 3600 });
      }
    }
    if (url.origin === 'https://oauth2.googleapis.com') return json(200);
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/profile') {
      return json(200, { emailAddress: 'me@x.com', historyId: String(this.history) });
    }
    if (path === '/history') {
      if (this.historyGone) {
        this.historyGone = false;
        return json(404, { error: { message: 'Gone' } });
      }
      const from = Number(url.searchParams.get('startHistoryId'));
      const ids = this.arrivals.slice(Math.max(0, from - 100));
      return json(200, {
        history: ids.map((id) => ({
          messagesAdded: [{ message: { id, labelIds: this.messages.get(id)?.labelIds } }],
        })),
        historyId: String(this.history),
      });
    }
    if (path === '/messages') {
      return json(200, { messages: [...this.messages.keys()].map((id) => ({ id })) });
    }
    const one = /^\/messages\/([^/]+)$/.exec(path);
    if (one !== null) {
      this.fetched.push(one[1] ?? '');
      const m = this.messages.get(one[1] ?? '');
      return m === undefined ? json(404) : json(200, m);
    }
    return json(404);
  };
}

let dir: string;
let svc: DataService;
let gmail: FakeGmail;
let token: string | undefined;
let states: GmailState[];
let ctl: GmailController;
let signedIn: boolean;
let aiAnswer: () => Promise<{ text: string; data: unknown }>;
let opened: string[];
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

const event = (title: string, date: string, time = '15:00') => ({
  candidates: [
    {
      title,
      semanticType: 'event',
      when: { date, startTime: time },
      ambiguities: [],
      sourceText: title,
    },
  ],
});

const items = (): string[] =>
  svc.db
    .all('SELECT title FROM items WHERE deleted_at IS NULL ORDER BY title')
    .map((r) => String(r.title));
const inFolder = (title: string): string | undefined => {
  const row = svc.db.get(
    'SELECT d.name AS name FROM items i JOIN directories d ON d.id = i.directory_id WHERE i.title = ? AND i.deleted_at IS NULL',
    [title],
  );
  return row === undefined ? undefined : String(row.name);
};
const waiting = async (): Promise<number> => (await ctl.state()).waiting;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-gmail-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
  gmail = new FakeGmail();
  token = undefined;
  states = [];
  signedIn = true;
  opened = [];
  aiAnswer = () => Promise.resolve({ text: '', data: { candidates: [] } });
  ctl = new GmailController({
    data: (op, args) => Promise.resolve(gmailOp(svc, op, args)),
    server: () => SERVER,
    open: (url) => {
      opened.push(url);
      return Promise.resolve();
    },
    listen: (): Promise<Loopback> =>
      Promise.resolve({
        port: 5555,
        result: Promise.resolve({ ticket: 't-1', error: null, state: 'state-1' }),
        close: () => undefined,
      }),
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
    ai: () => (signedIn ? { aiMail: vi.fn(() => aiAnswer()) } : undefined),
    fetch: (input, init) => gmail.fetch(input, init),
    now: () => Date.parse('2026-12-22T12:00:00Z'),
    sleep: () => Promise.resolve(),
    random: () => 'state-1',
    context: () => ({ zone: 'UTC', locale: 'en-GB' }),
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

const turnOn = async (patch: Parameters<GmailController['configure']>[0] = {}): Promise<void> => {
  await ctl.connect();
  await ctl.configure({ enabled: true, backDays: 7, ...patch });
  await settle();
};
/** Turning reading on starts a check on its own; wait for it to end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 0));
    if (!(await ctl.state()).syncing) return;
  }
};

describe('signing in', () => {
  it('asks for the mail permission, saves the token, and waits to be switched on', async () => {
    const s = await ctl.connect();
    expect(new URL(opened[0] ?? '').searchParams.get('service')).toBe('gmail');
    expect(token).toBe('refresh-1');
    expect(s).toMatchObject({ connected: true, account: 'me@x.com', enabled: false });
    expect(gmail.fetched).toEqual([]);
  });

  it('forgets the token on disconnect', async () => {
    await ctl.connect();
    const s = await ctl.disconnect();
    expect(token).toBeUndefined();
    expect(s).toMatchObject({ connected: false, enabled: false });
    expect(gmail.calls).toContain('POST /revoke');
  });
});

describe('what goes into the calendar', () => {
  it('adds a calendar invite straight into the Gmail folder', async () => {
    gmail.messages.set(
      'm1',
      build({
        id: 'm1',
        subject: 'Review',
        text: 'See invite',
        ics: ics('u1', 'Project review', '20261230T100000Z'),
      }),
    );
    await turnOn();
    expect(items()).toEqual(['Project review']);
    expect(inFolder('Project review')).toBe('Gmail');
    expect((await ctl.state()).added).toBe(1);
  });

  it('follows a changed invite and a cancellation', async () => {
    await turnOn();
    gmail.add({ id: 'm1', text: 'invite', ics: ics('u1', 'Review', '20261230T100000Z') });
    await ctl.run(false);
    expect(items()).toEqual(['Review']);
    gmail.add({ id: 'm2', text: 'moved', ics: ics('u1', 'Review', '20261230T140000Z') });
    await ctl.run(false);
    const start = svc.db.get('SELECT json FROM items WHERE title = ?', ['Review']);
    expect(String(start?.json)).toContain('14:00:00');
    gmail.add({
      id: 'm3',
      text: 'cancelled',
      ics: ics('u1', 'Review', '20261230T140000Z', 'CANCEL'),
    });
    await ctl.run(false);
    expect(items()).toEqual([]);
  });

  it('adds a booking from its event markup', async () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ '@type': 'Event', name: 'Jazz night', startDate: '2026-12-30T19:00:00Z' })}</script>`;
    gmail.messages.set('m1', build({ id: 'm1', html }));
    await turnOn();
    expect(items()).toEqual(['Jazz night']);
  });

  it('holds what the AI found until you say yes', async () => {
    aiAnswer = () => Promise.resolve({ text: '', data: event('Interview', '2026-12-28') });
    gmail.messages.set(
      'm1',
      build({
        id: 'm1',
        subject: 'Interview',
        text: 'Your interview is on Monday 28 December at 3 pm.',
      }),
    );
    await turnOn();
    expect(items()).toEqual([]);
    expect(await waiting()).toBe(1);
    const [one] = await ctl.suggestions();
    expect(one).toMatchObject({ title: 'Interview', source: 'ai' });
    await ctl.accept([one?.key ?? '']);
    expect(items()).toEqual(['Interview']);
    expect(inFolder('Interview')).toBe('Gmail');
    expect(await waiting()).toBe(0);
  });

  it('does not offer a dismissed event again', async () => {
    aiAnswer = () => Promise.resolve({ text: '', data: event('Interview', '2026-12-28') });
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'Your interview is on Monday 28 December at 3 pm.' }),
    );
    await turnOn();
    await ctl.dismiss();
    gmail.add({ id: 'm2', text: 'Reminder: your interview is on Monday 28 December at 3 pm.' });
    await ctl.run(false);
    expect(await waiting()).toBe(0);
    expect(items()).toEqual([]);
  });

  it('adds AI events without asking when approval is off', async () => {
    aiAnswer = () => Promise.resolve({ text: '', data: event('Interview', '2026-12-28') });
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'Your interview is on Monday 28 December at 3 pm.' }),
    );
    await turnOn({ approval: 'none' });
    expect(items()).toEqual(['Interview']);
  });

  it('asks for every event when approval is for all', async () => {
    gmail.messages.set(
      'm1',
      build({ id: 'm1', ics: ics('u1', 'Review', '20261230T100000Z'), text: 'invite' }),
    );
    await turnOn({ approval: 'all' });
    expect(items()).toEqual([]);
    expect(await waiting()).toBe(1);
  });

  it('skips an event the calendar already has', async () => {
    svc.itemsCreate({
      draft: {
        title: 'Project review',
        semanticType: 'event',
        temporal: {
          shape: 'interval',
          start: '2026-12-30T10:00:00Z',
          startZone: 'UTC',
          end: '2026-12-30T11:00:00Z',
          endZone: 'UTC',
        },
      },
    });
    gmail.messages.set(
      'm1',
      build({ id: 'm1', ics: ics('u1', 'Project review', '20261230T100000Z'), text: 'invite' }),
    );
    await turnOn();
    expect(items()).toEqual(['Project review']);
    expect((await ctl.state()).added).toBe(0);
  });
});

describe('what is not read', () => {
  it('leaves out Gmail tabs that are switched off, spam and blocked senders', async () => {
    const invite = (id: string, uid: string) => ({
      id,
      text: 'invite',
      ics: ics(uid, `Event ${uid}`, '20261230T100000Z'),
    });
    gmail.messages.set(
      'p',
      build({ ...invite('p', 'promo'), labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
    );
    gmail.messages.set('s', build({ ...invite('s', 'spam'), labels: ['SPAM'] }));
    gmail.messages.set('b', build({ ...invite('b', 'blocked'), from: 'X <x@bad.example.com>' }));
    gmail.messages.set('ok', build(invite('ok', 'fine')));
    await turnOn({ blocked: ['example.com'] });
    // example.com blocks ann@example.com too, so only a message from elsewhere gets through.
    expect(items()).toEqual([]);
    gmail.messages.set('ok2', build({ ...invite('ok2', 'fine2'), from: 'Bo <bo@other.org>' }));
    await ctl.configure({ blocked: ['bad.example.com', 'example.com'] });
    await ctl.configure({ backDays: 7, enabled: false });
    await ctl.configure({ enabled: true });
    await ctl.run(false);
    expect(items()).toEqual(['Event fine2']);
  });

  it('can be told to read only the kinds chosen', async () => {
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'invite', ics: ics('u1', 'Review', '20261230T100000Z') }),
    );
    await turnOn({ read: { invites: false } });
    expect(items()).toEqual([]);
  });

  it('does not send mailing lists or mail without a plan to the AI', async () => {
    const ask = vi.fn(() => Promise.resolve({ text: '', data: { candidates: [] } }));
    aiAnswer = ask;
    gmail.messages.set(
      'l',
      build({ id: 'l', list: true, text: 'Webinar on Friday at 3 pm, register now!' }),
    );
    gmail.messages.set(
      'n',
      build({ id: 'n', text: 'Just saying hello to you, how have you been lately?' }),
    );
    await turnOn();
    expect(ask).not.toHaveBeenCalled();
  });

  it('does not read a message twice', async () => {
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'invite', ics: ics('u1', 'Review', '20261230T100000Z') }),
    );
    await turnOn();
    gmail.historyGone = true;
    await ctl.run(false);
    expect(gmail.fetched.filter((id) => id === 'm1')).toHaveLength(1);
  });
});

describe('new mail', () => {
  it('reads only what arrived since the last check', async () => {
    await turnOn({ backDays: 0 });
    gmail.messages.set(
      'old',
      build({ id: 'old', text: 'invite', ics: ics('o', 'Old', '20261230T100000Z') }),
    );
    expect(items()).toEqual([]);
    gmail.add({ id: 'new', text: 'invite', ics: ics('n', 'New', '20261230T100000Z') });
    await ctl.run(false);
    expect(items()).toEqual(['New']);
    expect(gmail.fetched).toEqual(['new']);
  });

  it('starts again from the inbox when Gmail no longer keeps its place', async () => {
    await turnOn({ backDays: 0 });
    gmail.add({ id: 'a', text: 'invite', ics: ics('a', 'Alpha', '20261230T100000Z') });
    gmail.historyGone = true;
    await ctl.run(false);
    expect(items()).toEqual(['Alpha']);
  });
});

describe('the AI', () => {
  it('says so when there is no Synqroy account, and still reads invites', async () => {
    signedIn = false;
    gmail.messages.set(
      'i',
      build({ id: 'i', text: 'invite', ics: ics('u1', 'Review', '20261230T100000Z') }),
    );
    gmail.messages.set(
      't',
      build({ id: 't', text: 'Your interview is on Monday 28 December at 3 pm.' }),
    );
    await turnOn();
    expect(items()).toEqual(['Review']);
    expect((await ctl.state()).needsAccount).toBe(true);
  });

  it('stops for the day when the allowance is used up, and carries on later', async () => {
    let used = true;
    aiAnswer = () =>
      used
        ? Promise.reject(new ApiError(429, 'AI_QUOTA_EXCEEDED', 'used up'))
        : Promise.resolve({ text: '', data: event('Interview', '2026-12-28') });
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'Your interview is on Monday 28 December at 3 pm.' }),
    );
    await turnOn();
    const first = await ctl.state();
    expect(first.lastError).toContain('limit');
    expect(first.waiting).toBe(0);
    used = false;
    await ctl.run(false);
    expect((await ctl.state()).waiting).toBe(1);
  });
});

describe('telling the person', () => {
  it('makes a notice for a check that found events, and none for a quiet background check', async () => {
    gmail.messages.set(
      'm1',
      build({ id: 'm1', text: 'invite', ics: ics('u1', 'Review', '20261230T100000Z') }),
    );
    await turnOn();
    const first = (await ctl.state()).notice;
    expect(first).toMatchObject({ ok: true, added: 1 });
    expect(first?.text).toBe('1 event added from Gmail');
    await ctl.run(true);
    expect((await ctl.state()).notice?.id).toBe(first?.id);
    await ctl.run(false);
    expect((await ctl.state()).notice?.id).toBeGreaterThan(first?.id ?? 0);
  });

  it('reports a failure once from the background', async () => {
    await turnOn({ backDays: 0 });
    const before = (await ctl.state()).notice?.id ?? 0;
    const down = gmail.fetch;
    gmail.fetch = () => Promise.reject(new TypeError('offline'));
    await ctl.run(true);
    await ctl.run(true);
    const s = await ctl.state();
    expect(s.lastError).toContain('Could not reach Google');
    expect(s.notice).toMatchObject({ ok: false });
    expect(s.notice?.id).toBe(before + 1);
    gmail.fetch = down;
  });
});
