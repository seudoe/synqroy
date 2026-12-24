import { ProviderError, type AiProvider } from '@synqroy/ai';
import type { Item } from '@synqroy/core';
import type { PullPage, PushResult } from '@synqroy/sync';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { builder, folder, item, newId } from '../test/fixtures.js';
import { startServer } from '../test/harness.js';
import { loadConfig } from './config.js';
import { openAiCompatible } from './providers.js';

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  s = await startServer({ AI_DAILY_CAPTURE: '2', AI_DAILY_MAIL: '1' });
});
afterAll(async () => {
  await s.stop();
});

type Device = Awaited<ReturnType<typeof s.signIn>>;
const push = (d: Device, ops: unknown[]) =>
  d.call<{ results: PushResult[] }>('POST', '/v1/sync/push', { ops });
const pull = async (d: Device, cursor = 0) =>
  (await d.call<PullPage>('GET', `/v1/sync/pull?cursor=${String(cursor)}`)).body;

describe('resetting an accounts data', () => {
  it('empties the account and tells a device that was caught up to start again', async () => {
    const a = await s.signIn('reset@example.com');
    await push(a, [builder().createItem(item())]);
    const before = await pull(a);
    expect(before.changes.length).toBeGreaterThan(0);
    expect((await a.call('POST', '/v1/sync/reset')).status).toBe(200);
    // Even a device that held everything is told to start again, not given an empty page.
    const stale = await a.call('GET', `/v1/sync/pull?cursor=${String(before.nextCursor)}`);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { code: 'ACCOUNT_RESET' } });
    expect((await pull(a)).changes).toEqual([]);
  });
});

describe('sign-in', () => {
  it('gives tokens once per code and only with the right verifier', async () => {
    const grant = await s.authorize('flow@example.com');
    expect(grant.location.searchParams.get('state')).toBe('state-123456');
    const body = {
      code: grant.code,
      codeVerifier: 'x'.repeat(43),
      redirectUri: grant.redirectUri,
    };
    expect((await s.post('/v1/desktop/token', body)).status).toBe(401);
    // The failed attempt used the code up.
    const again = { ...body, codeVerifier: grant.verifier };
    expect((await s.post('/v1/desktop/token', again)).status).toBe(401);
  });

  it('refuses redirect addresses that leave the machine', async () => {
    const query = new URLSearchParams({
      code_challenge: 'a'.repeat(43),
      state: 'state-123456',
      redirect_uri: 'https://example.com/callback',
      device_name: 'x',
      platform: 'x',
    });
    expect((await s.request(`/v1/desktop/authorize?${query.toString()}`)).status).toBe(400);
  });

  it('rotates refresh tokens and ends the session when one is reused', async () => {
    const d = await s.signIn('rotate@example.com');
    const first = await s.post('/v1/auth/refresh', { refreshToken: d.refreshToken });
    expect(first.status).toBe(200);
    const next = (await first.json()) as { refreshToken: string; accessToken: string };
    expect((await s.post('/v1/auth/refresh', { refreshToken: d.refreshToken })).status).toBe(401);
    expect((await s.post('/v1/auth/refresh', { refreshToken: next.refreshToken })).status).toBe(
      401,
    );
    expect((await d.call('GET', '/v1/account')).status).toBe(401);
  });

  it('expires access tokens and rejects altered ones', async () => {
    const d = await s.signIn('expire@example.com');
    const bad = await s.request('/v1/account', {
      headers: { authorization: `Bearer ${d.accessToken.slice(0, -2)}xx` },
    });
    expect(bad.status).toBe(401);
    s.clock.now += 16 * 60_000;
    expect((await d.call('GET', '/v1/account')).status).toBe(401);
  });

  it('lets one device remove another and ask it to erase', async () => {
    const a = await s.signIn('devices@example.com', 'A');
    const b = await s.signIn('devices@example.com', 'B');
    expect(a.userId).toBe(b.userId);
    const list = await a.call<{ devices: { id: string }[] }>('GET', '/v1/devices');
    expect(list.body.devices).toHaveLength(2);
    await a.call('DELETE', `/v1/devices/${b.deviceId}?wipe=true`);
    const gone = await b.call<{ error: { code: string } }>('GET', '/v1/account');
    expect(gone.body.error.code).toBe('DEVICE_WIPE');
    const refresh = await s.post('/v1/auth/refresh', { refreshToken: b.refreshToken });
    expect(((await refresh.json()) as { error: { code: string } }).error.code).toBe('DEVICE_WIPE');
  });
});

describe('sync', () => {
  it('moves changes between devices, once', async () => {
    const a = await s.signIn('sync@example.com', 'A');
    const b = await s.signIn('sync@example.com', 'B');
    const work = folder('Work');
    const task = item({ directoryId: work.id });
    const op = builder();
    const ops = [op.createDirectory(work), op.createItem(task)];
    expect((await push(a, ops)).body.results.map((r) => r.status)).toEqual(['applied', 'applied']);
    const cursor = (await pull(b)).nextCursor;
    expect((await pull(b)).changes.map((c) => c.type)).toEqual(['directory', 'item']);
    // Sending the same operations again changes nothing.
    expect((await push(a, ops)).body.results.map((r) => r.status)).toEqual(['applied', 'applied']);
    expect((await pull(b, cursor)).changes).toEqual([]);
  });

  it('keeps the later edit and records what it replaced', async () => {
    const a = await s.signIn('conflict@example.com', 'A');
    const b = await s.signIn('conflict@example.com', 'B');
    const task = item({ title: 'Old' });
    await push(a, [builder().createItem(task)]);
    await push(a, [builder().patchItem(task, { ...task, title: 'From A' })]);
    const second = await push(b, [builder().patchItem(task, { ...task, title: 'From B' })]);
    expect(second.body.results[0]?.status).toBe('conflict_applied');
    const page = await pull(a);
    expect(page.changes[0]?.entity).toMatchObject({ title: 'From B' });
    expect(page.conflicts).toEqual([
      expect.objectContaining({ field: 'title', kept: 'From B', lost: 'From A' }),
    ]);
  });

  it('lets a deletion win over a later edit and sends the truth back', async () => {
    const a = await s.signIn('delete@example.com', 'A');
    const task = item();
    await push(a, [builder().createItem(task), builder().deleteItem(task)]);
    const cursor = (await pull(a)).nextCursor;
    const late = await push(a, [builder().patchItem(task, { ...task, title: 'Too late' })]);
    expect(late.body.results[0]?.status).toBe('conflict_rejected');
    const page = await pull(a, cursor);
    expect(page.changes[0]?.entity).toMatchObject({ title: 'Dentist' });
    expect(page.conflicts[0]?.field).toBe('item');
  });

  it('keeps one item when two devices create the same outside thing', async () => {
    const a = await s.signIn('twin@example.com', 'A');
    const b = await s.signIn('twin@example.com', 'B');
    const source = {
      kind: 'extension',
      extensionId: 'synqroy.leetcode',
      externalId: 'lc-1',
    } as Item['source'];
    const first = item({ source });
    const second = item({ source });
    await push(a, [builder().createItem(first)]);
    await push(b, [builder().createItem(second)]);
    // B has not pulled yet and edits its own copy.
    await push(b, [builder().patchItem(second, { ...second, title: 'Renamed' })]);
    const items = (await pull(a)).changes.filter((c) => c.type === 'item');
    expect(items.filter((c) => c.entity !== null).map((c) => c.key)).toEqual([first.id]);
    expect(items.find((c) => c.key === first.id)?.entity).toMatchObject({ title: 'Renamed' });
    expect(items.find((c) => c.key === second.id)?.entity).toBeNull();
  });

  it('refuses bad operations one by one', async () => {
    const a = await s.signIn('bad@example.com', 'A');
    const ok = item();
    const results = await push(a, [
      { opId: 'junk', kind: 'item.explode' },
      builder().createItem(item({ priority: 99 as never })),
      builder().createItem(ok),
    ]);
    expect(results.body.results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'applied']);
    expect((await pull(a)).changes.map((c) => c.key)).toEqual([ok.id]);
  });

  it('accepts uploads as large as each route allows', async () => {
    const a = await s.signIn('big@example.com');
    const ops = Array.from({ length: 150 }, () => builder().createItem(item()));
    expect(JSON.stringify(ops).length).toBeGreaterThan(100_000);
    const pushed = await push(a, ops);
    expect(pushed.status).toBe(200);
    const bytes = 'x'.repeat(200_000);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const file = await s.request(`/v1/files/${sha}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'text/plain' },
      body: bytes,
    });
    expect(file.status).toBeLessThan(300);
  });

  it('rejects an oversized push and an unknown cursor', async () => {
    const a = await s.signIn('limits@example.com');
    const huge = await a.call('POST', '/v1/sync/push', { ops: ['x'.repeat(1_100_000)] });
    expect(huge.status).toBe(413);
    expect((await a.call('GET', '/v1/sync/pull?cursor=99')).status).toBe(409);
  });
});

describe('isolation between accounts', () => {
  it('never shows or changes another account through any route', async () => {
    const alice = await s.signIn('alice@example.com', 'Alice laptop');
    const mallory = await s.signIn('mallory@example.com', 'Mallory laptop');
    const secret = item({ title: 'secret-title' });
    await push(alice, [builder().createItem(secret)]);
    await alice.call('PUT', '/v1/installations/dev.secret', {
      version: '1.0.0',
      name: 'secret-extension',
      enabled: true,
      capabilities: [],
    });
    const bytes = 'secret-file';
    const sha = createHash('sha256').update(bytes).digest('hex');
    await s.request(`/v1/files/${sha}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${alice.accessToken}`, 'content-type': 'text/plain' },
      body: bytes,
    });

    for (const path of [
      '/v1/account',
      '/v1/account/export',
      '/v1/devices',
      '/v1/sync/pull',
      '/v1/installations',
      '/v1/ai/info',
    ]) {
      const r = await mallory.call('GET', path);
      expect(r.status, path).toBe(200);
      expect(JSON.stringify(r.body), path).not.toMatch(/secret|alice/i);
    }
    expect((await mallory.call('GET', `/v1/files/${sha}`)).status).toBe(404);
    expect(
      (await mallory.call('PATCH', `/v1/devices/${alice.deviceId}`, { name: 'mine' })).status,
    ).toBe(404);
    expect((await mallory.call('DELETE', `/v1/devices/${alice.deviceId}`)).status).toBe(404);
    await mallory.call('DELETE', '/v1/installations/dev.secret');
    // The same ids in another account are separate entities.
    const edit = await push(mallory, [builder().patchItem(secret, { ...secret, title: 'owned' })]);
    expect(edit.body.results[0]?.status).toBe('rejected');
    await push(mallory, [builder().deleteItem(secret)]);
    expect((await pull(alice)).changes[0]?.entity).toMatchObject({ title: 'secret-title' });
    const kept = await alice.call<{ installations: unknown[] }>('GET', '/v1/installations');
    expect(kept.body.installations).toHaveLength(1);
  });

  it('needs a token on every private route', async () => {
    for (const [method, path] of [
      ['GET', '/v1/account'],
      ['GET', '/v1/account/export'],
      ['DELETE', '/v1/account'],
      ['GET', '/v1/devices'],
      ['POST', '/v1/sync/push'],
      ['GET', '/v1/sync/pull'],
      ['GET', '/v1/sync/events'],
      ['GET', '/v1/installations'],
      ['POST', '/v1/jobs/lease'],
      ['GET', `/v1/files/${'a'.repeat(64)}`],
      ['POST', '/v1/ai/chat'],
      ['POST', '/v1/ai/extract'],
      ['POST', '/v1/ai/mail'],
      ['POST', '/v1/ai/complete'],
      ['GET', '/v1/ai/info'],
    ] as const) {
      expect((await s.request(path, { method })).status, path).toBe(401);
    }
    expect((await s.request('/api/auth/sign-in/email-otp', { method: 'POST' })).status).toBe(404);
  });
});

describe('jobs, files and account', () => {
  it('gives a background job to one device at a time', async () => {
    const a = await s.signIn('lease@example.com', 'A');
    const b = await s.signIn('lease@example.com', 'B');
    const ask = { extensionId: 'dev.x', jobId: 'poll', intervalSec: 60 };
    const granted = async (d: Device) =>
      (await d.call<{ granted: boolean }>('POST', '/v1/jobs/lease', ask)).body.granted;
    expect(await granted(a)).toBe(true);
    expect(await granted(b)).toBe(false);
    expect(await granted(a)).toBe(true);
    s.clock.now += 61_000;
    expect(await granted(b)).toBe(true);
  });

  it('stores a file only under its own checksum', async () => {
    const a = await s.signIn('files@example.com');
    const put = (sha: string) =>
      s.request(`/v1/files/${sha}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'text/plain' },
        body: 'hello',
      });
    expect((await put('0'.repeat(64))).status).toBe(400);
    const sha = createHash('sha256').update('hello').digest('hex');
    expect((await put(sha)).status).toBe(200);
    expect((await a.call('GET', `/v1/files/${sha}`)).body).toBe('hello');
  });

  it('exports and then deletes everything', async () => {
    const a = await s.signIn('bye@example.com');
    await push(a, [builder().createItem(item({ title: 'Goodbye' }))]);
    const exported = await a.call('GET', '/v1/account/export');
    expect(JSON.stringify(exported.body)).toContain('Goodbye');
    expect((await a.call('DELETE', '/v1/account', { confirmEmail: 'no@no.com' })).status).toBe(400);
    const done = await a.call('DELETE', '/v1/account', { confirmEmail: 'bye@example.com' });
    expect(done.status).toBe(200);
    expect((await a.call('GET', '/v1/account')).status).toBe(401);
    const again = await s.signIn('bye@example.com');
    expect(again.userId).not.toBe(a.userId);
    expect((await pull(again)).changes).toEqual([]);
  });
});

describe('pull pages', () => {
  it('carry the folders an item needs, even when those are on a later page', async () => {
    const a = await s.signIn('pages@example.com');
    const outer = folder('Outer');
    const inner = folder('Inner', outer.id);
    const filed = item({ title: 'Filed', directoryId: inner.id });
    const op = builder();
    await push(a, [op.createDirectory(outer), op.createDirectory(inner), op.createItem(filed)]);
    // Renaming moves the folders behind the item in the change order.
    await push(a, [op.renameDirectory(outer, 'Outer 2'), op.renameDirectory(inner, 'Inner 2')]);
    const first = (await a.call<PullPage>('GET', '/v1/sync/pull?cursor=0&limit=1')).body;
    expect(first.hasMore).toBe(true);
    expect(first.changes.map((c) => c.key).sort()).toEqual([filed.id, inner.id, outer.id].sort());
  });
});

describe('AI gateway', () => {
  const chat = { turnId: '', purpose: 'assistant', messages: [{ role: 'user', content: 'hi' }] };

  it('answers with a placeholder when no key is set', async () => {
    const a = await s.signIn('ai@example.com');
    const r = await a.call<string>('POST', '/v1/ai/chat', { ...chat, turnId: newId() });
    expect(r.body).toContain('event: text');
    expect(r.body).toContain('No AI key is set');
  });

  it('stops at the daily limit and at the calls-per-turn limit', async () => {
    const a = await s.signIn('quota@example.com');
    const extract = () => a.call('POST', '/v1/ai/extract', { text: 'lunch at 1', schema: {} });
    expect([(await extract()).status, (await extract()).status]).toEqual([200, 200]);
    expect((await extract()).status).toBe(429);
    const turnId = newId();
    const statuses = [];
    for (let i = 0; i < 14; i++) {
      statuses.push((await a.call('POST', '/v1/ai/chat', { ...chat, turnId })).status);
    }
    expect(statuses.filter((x) => x === 200)).toHaveLength(13);
    const info = await a.call<{ quotas: { assistant: { remaining: number } } }>(
      'GET',
      '/v1/ai/info',
    );
    expect(info.body.quotas.assistant.remaining).toBe(49);
  });

  it('reads mail on an allowance of its own, apart from captures', async () => {
    const a = await s.signIn('mail@example.com');
    const mail = () => a.call('POST', '/v1/ai/mail', { text: 'dinner on friday', schema: {} });
    expect((await mail()).status).toBe(200);
    expect((await mail()).status).toBe(429);
    // Captures were not touched by it.
    const capture = await a.call('POST', '/v1/ai/extract', { text: 'lunch', schema: {} });
    expect(capture.status).toBe(200);
    const info = await a.call<{ quotas: { mail: { limit: number; remaining: number } } }>(
      'GET',
      '/v1/ai/info',
    );
    expect(info.body.quotas.mail).toEqual({ limit: 1, remaining: 0 });
  });

  it('moves to the next provider when one is rate limited', async () => {
    const limited: AiProvider = {
      id: 'first',
      model: 'm',
      vision: false,
      chat: () => {
        throw new ProviderError('rate_limit', 'slow down', 60_000);
      },
    };
    const second = openAiCompatible({
      id: 'second',
      model: 'm2',
      vision: true,
      baseUrl: 'http://model.invalid',
      apiKey: 'k',
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"title":"Lunch"}' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
          ),
        ),
    });
    const other = await startServer({}, { providers: [limited, second] });
    try {
      const a = await other.signIn('fallback@example.com');
      const r = await a.call('POST', '/v1/ai/complete', {
        extensionId: 'dev.x',
        prompt: 'p',
        schema: { type: 'object' },
      });
      expect(r.body).toMatchObject({ data: { title: 'Lunch' } });
    } finally {
      await other.stop();
    }
  });

  it('does not charge for a request no provider answered', async () => {
    const down: AiProvider = {
      id: 'down',
      model: 'm',
      vision: false,
      chat: () => {
        throw new ProviderError('failed', 'no');
      },
    };
    const other = await startServer({}, { providers: [down] });
    try {
      const a = await other.signIn('refund@example.com');
      const r = await a.call('POST', '/v1/ai/extract', { text: 'x', schema: {} });
      expect(r.status).toBe(503);
      const info = await a.call('GET', '/v1/ai/info');
      expect(info.body).toMatchObject({ quotas: { capture: { limit: 20, remaining: 20 } } });
    } finally {
      await other.stop();
    }
  });

  it('collects and deduplicates Groq keys from GROQ_API_KEY and GROQ_API_KEYS', () => {
    const config = loadConfig({
      GROQ_API_KEYS: ' a , b , , a ',
      SYNQROY_DATA_DIR: join(tmpdir(), 'synqroy-config'),
    });
    expect(config.GROQ_API_KEY).toBe('a');
    expect(config.groqApiKeys).toEqual(['a', 'b']);

    const combined = loadConfig({
      GROQ_API_KEY: 'a,b',
      GROQ_API_KEYS: 'b,c',
      SYNQROY_DATA_DIR: join(tmpdir(), 'synqroy-config'),
    });
    expect(combined.GROQ_API_KEY).toBe('a');
    expect(combined.groqApiKeys).toEqual(['a', 'b', 'c']);
  });

  it('refuses a list of Gemini keys and exposes a single groq provider in /v1/ai/info', async () => {
    expect(() => loadConfig({ GEMINI_API_KEY: 'a,b', SYNQROY_DATA_DIR: 'unused' })).toThrow(
      /not rotated/,
    );
    const other = await startServer({ GROQ_API_KEYS: 'k1,k2,k3' });
    try {
      const a = await other.signIn('keys@example.com');
      const info = await a.call<{ providers: { id: string }[]; voice: boolean }>(
        'GET',
        '/v1/ai/info',
      );
      expect(info.body.providers.map((p) => p.id)).toEqual(['groq']);
      expect(info.body.voice).toBe(true);
    } finally {
      await other.stop();
    }
  });

  it('counts previews of speech apart from finished notes, and not against everyone', async () => {
    const other = await startServer(
      { AI_DAILY_VOICE: '1', AI_DAILY_VOICE_LIVE: '2', AI_DAILY_ALL_USERS: '2' },
      { transcribe: () => Promise.resolve('words') },
    );
    try {
      const a = await other.signIn('live@example.com');
      const hear = async (live: boolean) =>
        (
          await a.call('POST', '/v1/ai/transcribe', {
            audio: 'c291bmQ=',
            mime: 'audio/webm',
            ...(live ? { live } : {}),
          })
        ).status;
      expect([await hear(true), await hear(true), await hear(true)]).toEqual([200, 200, 429]);
      // The finished note still has its own allowance, and the all-users limit was not touched.
      expect(await hear(false)).toBe(200);
      expect(await hear(false)).toBe(429);
    } finally {
      await other.stop();
    }
  });
});
