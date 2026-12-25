import { describe, expect, expectTypeOf, it } from 'vitest';
import { METHODS, isMethodName } from '@synqroy/protocol';
import { chunks, createApi, createEvents, type SynqroyApi } from './api.js';
import { recurrence, time } from './time.js';
import type { ProjectedItem } from './types.js';

function setup(reply: (method: string) => unknown = () => ({})) {
  const sent: { method: string; params: unknown }[] = [];
  const api = createApi(
    (method, params = {}) => {
      sent.push({ method, params });
      return Promise.resolve(reply(method));
    },
    createEvents(() => undefined),
    { commands: new Map(), jobs: new Map(), views: new Map() },
  );
  return { api, sent };
}

const AT = '2026-01-26T09:30:00Z';
const LATER = '2026-01-26T10:30:00Z';
const input = {
  title: 'x',
  temporal: time.interval(AT, LATER, 'Asia/Kolkata'),
  recurrence: recurrence.rule('FREQ=WEEKLY'),
  metadata: { a: 1 },
};

/** One realistic use of every function in `ctx.api`. */
const everything = (api: SynqroyApi): unknown[] => [
  api.items.get('i'),
  api.items.query({ window: { start: AT, end: LATER }, limit: 5 }),
  api.items.create(input),
  api.items.update('i', { title: 'y', description: null }, { expectedRevision: 1 }),
  api.items.upsert('e', input),
  api.items.upsertMany([{ externalId: 'e', ...input }]),
  api.items.delete(['i']),
  api.items.restore(['i']),
  api.items.move(['i'], null),
  api.items.changesSince(0),
  api.provided.set('holidays', [{ id: 'e', title: 'x', temporal: input.temporal }]),
  api.occurrences.query({ start: AT, end: LATER }),
  api.recurrence.skipOccurrence('s', AT),
  api.recurrence.overrideOccurrence('s', AT, { title: 'moved' }),
  api.directories.list(),
  api.directories.get('d'),
  api.directories.create('n'),
  api.directories.rename('d', 'n'),
  api.directories.move('d', null),
  api.availability.query(AT, LATER),
  api.availability.findFreeSlots({ start: AT, end: LATER, minutes: 30 }),
  api.alerts.list('i'),
  api.alerts.set('i', [{ offset: 'PT10M' }]),
  api.notifications.show({ title: 't' }),
  api.notifications.schedule({ key: 'k', at: AT, title: 't' }),
  api.notifications.cancel('k'),
  api.notifications.list(),
  ...[api.storage.local, api.storage.synced].flatMap((s) => [
    s.get('k'),
    s.set('k', 1),
    s.delete('k'),
    s.keys(),
    s.entries('k'),
    s.clear(),
  ]),
  api.secrets.get('k'),
  api.secrets.set('k', 'v'),
  api.secrets.delete('k'),
  api.network.fetch('https://api.example.com', { method: 'POST', body: { a: 1 } }),
  api.auth.connect('p', ['read']),
  api.auth.getSession('p'),
  api.auth.listSessions(),
  api.auth.disconnect('p'),
  api.commands.register('a.b.c', () => undefined),
  api.commands.execute('a.b.c', 1),
  api.views.postMessage('v', { a: 1 }),
  api.views.setBadge('v', 2),
  api.views.setTitle('v', 't'),
  api.views.reveal('v'),
  api.statusBar.update('s', { text: 't' }),
  api.statusBar.hide('s'),
  api.window.showMessage('hi'),
  api.window.showQuickPick([{ id: 'a', label: 'A' }], { title: 't' }),
  api.window.showInputBox({ prompt: 'p' }),
  api.window.openExternal('https://example.test/'),
  api.window.withProgress('Working', () => Promise.resolve()),
  api.settings.get('k'),
  api.settings.getAll(),
  api.settings.update('k', true),
  api.permissions.check('network'),
  api.permissions.request('network', 'why'),
  api.scheduler.register({ id: 'j', every: 'PT15M' }),
  api.scheduler.cancel('j'),
  api.scheduler.list(),
  api.environment.get(),
  api.ai.complete('p'),
  api.ai.extract('t', {}),
];

describe('contract with the host', () => {
  it('sends only messages the protocol accepts, and covers every public method', async () => {
    const { api, sent } = setup((m) =>
      m === 'items.upsertMany'
        ? { created: [], updated: [], unchanged: [], failed: [] }
        : m === 'network.fetch'
          ? { status: 200, headers: {}, body: '', bodyEncoding: 'utf8', url: 'https://a.example' }
          : {},
    );
    await Promise.all(everything(api));
    for (const level of ['debug', 'info', 'warn', 'error'] as const) api.log[level]('m');
    const wrong = sent.flatMap(({ method, params }) => {
      if (!isMethodName(method)) return [`${method}: unknown`];
      // What survives the worker boundary.
      const wire = JSON.parse(JSON.stringify(params)) as unknown;
      const r = METHODS[method].params.safeParse(wire);
      return r.success ? [] : [`${method}: ${r.error.message}`];
    });
    expect(wrong).toEqual([]);
    const used = new Set(sent.map((s) => s.method));
    const unused = Object.keys(METHODS).filter((m) => !used.has(m));
    // Sent by the runtime itself, not by extension code.
    expect(unused).toEqual(['lifecycle.ready', 'lifecycle.heartbeat', 'lifecycle.failed']);
  });
});

describe('ergonomics', () => {
  it('explains a missing temporal before sending anything', async () => {
    const { api, sent } = setup();
    await expect(api.items.create({ title: 'x' } as never)).rejects.toThrow(/time\.moment/);
    await expect(api.items.create({ temporal: input.temporal } as never)).rejects.toThrow(/title/);
    expect(sent).toEqual([]);
  });

  it('splits a long upsert and joins the results with positions in the original list', async () => {
    let part = 0;
    const { api, sent } = setup(() => ({
      created: [`c${String(part)}`],
      updated: [],
      unchanged: [],
      failed: part++ === 1 ? [{ index: 0, error: { code: 'X', message: 'm' } }] : [],
    }));
    const entries = Array.from({ length: 1200 }, (_, i) => ({ externalId: String(i), ...input }));
    const r = await api.items.upsertMany(entries);
    expect(sent).toHaveLength(3);
    expect(r.created).toEqual(['c0', 'c1', 'c2']);
    expect(r.failed[0]?.index).toBe(500);
    await expect(api.items.upsertMany(entries, { atomic: true })).rejects.toThrow(/atomic/);
  });

  it('also splits by size, so one message stays under the host limit', () => {
    expect(chunks(['x'.repeat(400), 'y'.repeat(400)], 500, 500)).toHaveLength(2);
    expect(chunks([])).toEqual([]);
  });

  it('turns a fetch result into a fetch-like response', async () => {
    const { api, sent } = setup(() => ({
      status: 201,
      headers: { 'content-type': 'application/json' },
      body: btoa('{"ok":true}'),
      bodyEncoding: 'base64',
      url: 'https://api.example.com/final',
    }));
    const res = await api.network.fetch('https://api.example.com', { body: 'raw' });
    expect([res.ok, res.status, res.headers.get('content-type')]).toEqual([
      true,
      201,
      'application/json',
    ]);
    expect(await res.json()).toEqual({ ok: true });
    expect(await res.text()).toBe('{"ok":true}');
    expect((await res.arrayBuffer()).byteLength).toBe(11);
    expect(sent[0]?.params).toMatchObject({ body: 'raw' });
    // Bytes travel as base64, and only the part a view points at.
    const bytes = new Uint8Array([9, 0, 255, 16, 9]).subarray(1, 4);
    await api.network.fetch('https://a.example', { method: 'POST', body: bytes });
    await api.network.fetch('https://a.example', { method: 'POST', body: bytes.slice().buffer });
    for (const message of sent.slice(-2)) {
      expect(message.params).toMatchObject({ body: 'AP8Q', bodyEncoding: 'base64', headers: {} });
    }
  });

  it('makes TypeScript handle partial visibility', () => {
    const title = (item: ProjectedItem): string | undefined => {
      if (item.level === 'discover' || item.level === 'availability') {
        expectTypeOf(item).not.toHaveProperty('title');
        return undefined;
      }
      expectTypeOf(item.title).toBeString();
      return item.title;
    };
    expect(title({ level: 'discover', id: 'a' })).toBeUndefined();
  });
});
