import { createPublicKey, verify } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../test/harness.js';
import { SHARED_URL, extensionPackage, zip } from '../test/packages.js';
import { signedText } from './market/market.js';

const ID = 'acme.contests';
let upstream = 200;
let asked: Record<string, string>[] = [];

let s: Awaited<ReturnType<typeof startServer>>;
type User = Awaited<ReturnType<typeof s.signIn>>;
let devId = '';
let second: User;
let reader: User;
let token = '';

beforeAll(async () => {
  s = await startServer(
    {},
    {
      reach: {
        resolve: () => Promise.resolve(['93.184.216.34']),
        transport: (req) => {
          asked.push(req.headers);
          return Promise.resolve({
            status: upstream,
            headers: { 'content-type': 'application/json', 'set-cookie': 'a=1' },
            body: Buffer.from('[1]'),
          });
        },
      },
    },
  );
  // A developer is its own kind of account; people are the ones who read, install and review.
  devId =
    (await s.server.deps.devAccounts.register('Dev', 'dev@example.com', 'correct horse')) ?? '';
  second = await s.signIn('second@example.com');
  reader = await s.signIn('reader@example.com');
});
afterAll(async () => {
  await s.stop();
});

const publish = async (data: Buffer, as = token) => {
  const r = await s.request('/v1/market/publish', {
    method: 'POST',
    headers: { authorization: `Bearer ${as}`, 'content-type': 'application/zip' },
    body: new Uint8Array(data),
  });
  return { status: r.status, body: (await r.json()) as { error?: { message: string } } };
};

interface Detail {
  version: string;
  sha256: string;
  signature: string;
  installs: number;
  engines: { synqroy: string; api: string };
  rating: number | null;
  readme: string;
  reviewList: { author: string; mine: boolean; key: string }[];
}

describe('marketplace', () => {
  it('lets one account claim one name, and keeps "synqroy" for admins', async () => {
    const { market } = s.server.deps;
    const person = (userId: string, isAdmin = false) => ({ userId, isAdmin });
    const other = 'another-developer';
    await expect(market.claim(person(devId), 'synqroy')).rejects.toThrow('reserved');
    await expect(market.claim(person(devId), 'No Spaces')).rejects.toThrow('small letters');
    await market.claim(person(devId), 'acme');
    await expect(market.claim(person(devId), 'second')).rejects.toThrow('already');
    await expect(market.claim(person(other), 'acme')).rejects.toThrow('taken');
    await market.claim(person('an-admin', true), 'synqroy');
    token = await market.newPublishToken(devId);
  });

  it('checks an upload before it can wait for approval', async () => {
    expect((await publish(extensionPackage(ID, '1.0.0'), 'chx_wrong')).status).toBe(401);
    expect((await publish(Buffer.from('not a zip'))).status).toBe(400);
    expect((await publish(zip({ 'main.js': '' }))).status).toBe(400);
    const other = await publish(extensionPackage('other.contests', '1.0.0'));
    expect(other.body.error?.message).toContain('publisher name');

    expect((await publish(extensionPackage(ID, '1.0.0'))).status).toBe(200);
    const again = await publish(extensionPackage(ID, '1.0.0'));
    expect(again.body.error?.message).toContain('higher than 1.0.0');
  });

  it('shows nothing and shares nothing before approval', async () => {
    const list = await reader.call<{ extensions: unknown[] }>('GET', '/v1/market/extensions');
    expect(list.body.extensions).toEqual([]);
    expect((await reader.call('GET', `/v1/market/extensions/${ID}`)).status).toBe(404);
    const file = await reader.call('GET', `/v1/market/extensions/${ID}/1.0.0/package`);
    expect(file.status).toBe(404);
    const shared = await reader.call('POST', '/v1/market/shared', {
      extensionId: ID,
      url: SHARED_URL,
    });
    expect(shared.status).toBe(404);
    // Admins fetch it from their own page, which the admin tests cover.
  });

  it('signs what an admin approves', async () => {
    await s.server.deps.market.approve(ID, '1.0.0');
    const key = await reader.call<{ publicKey: string }>('GET', '/v1/market/key');
    const { body } = await reader.call<Detail>('GET', `/v1/market/extensions/${ID}`);
    const publicKey = createPublicKey({
      key: Buffer.from(key.body.publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const text = Buffer.from(signedText(ID, body.version, body.sha256));
    expect(verify(null, text, publicKey, Buffer.from(body.signature, 'base64'))).toBe(true);
    expect(body.readme).toBe('Read me');
  });

  it('finds extensions by words and category', async () => {
    const find = async (query: string) =>
      (await reader.call<{ extensions: unknown[] }>('GET', `/v1/market/extensions?${query}`)).body
        .extensions.length;
    expect(await find('q=contest')).toBe(1);
    expect(await find('q=upcoming&sort=rating')).toBe(1);
    expect(await find('q=holiday')).toBe(0);
    expect(await find('category=Education&sort=newest')).toBe(1);
    expect(await find('category=Games&sort=installs')).toBe(0);
  });

  it('counts the accounts that have it installed, and keeps one review each', async () => {
    const path = `/v1/market/extensions/${ID}`;
    const save = { version: '1.0.0', name: 'Contests', enabled: true, capabilities: [] };
    await reader.call('PUT', `/v1/installations/${ID}`, save);
    await reader.call('PUT', `/v1/installations/${ID}`, save);
    await second.call('PUT', `/v1/installations/${ID}`, save);
    expect((await reader.call<Detail>('GET', path)).body.installs).toBe(2);
    // What the listed version needs of the app, so the app can say "needs a newer Synqroy".
    expect((await reader.call<Detail>('GET', path)).body.engines.api).toMatch(/^\^?\d+\.\d+\.\d+/);
    await second.call('DELETE', `/v1/installations/${ID}`);
    expect((await reader.call<Detail>('GET', path)).body.installs).toBe(1);
    await second.call('PUT', `/v1/installations/${ID}`, save);
    await reader.call('PUT', `${path}/review`, { stars: 2, text: 'meh' });
    await reader.call('PUT', `${path}/review`, { stars: 5, text: 'good' });
    expect((await reader.call('PUT', `${path}/review`, { stars: 6, text: '' })).status).toBe(400);
    let { body } = await reader.call<Detail>('GET', path);
    expect([body.installs, body.rating, body.reviewList.length]).toEqual([2, 5, 1]);
    expect(body.reviewList[0]?.mine).toBe(true);
    expect(JSON.stringify(body.reviewList)).not.toContain('example.com');

    await s.server.deps.market.removeReviewByKey(ID, body.reviewList[0]?.key ?? '');
    ({ body } = await reader.call<Detail>('GET', path));
    expect(body.rating).toBeNull();
  });

  it('fetches shared data once and keeps the old answer when the website fails', async () => {
    asked = [];
    const get = () =>
      reader.call<{ body: string; headers: Record<string, string> }>('POST', '/v1/market/shared', {
        extensionId: ID,
        url: SHARED_URL,
      });
    const first = await get();
    await get();
    expect(asked).toHaveLength(1);
    expect(Buffer.from(first.body.body, 'base64').toString()).toBe('[1]');
    expect(first.body.headers['set-cookie']).toBeUndefined();
    expect(Object.keys(asked[0] ?? {})).not.toContain('authorization');

    s.clock.now += 61 * 60_000;
    upstream = 500;
    reader = await s.signIn('reader@example.com');
    expect((await get()).status).toBe(200);
    expect(asked).toHaveLength(2);
    upstream = 200;
    const elsewhere = await reader.call('POST', '/v1/market/shared', {
      extensionId: ID,
      url: 'https://api.example.com/other',
    });
    expect(elsewhere.status).toBe(404);
  });

  it('answers update checks only for copies that came from here', async () => {
    await publish(extensionPackage(ID, '1.1.0'));
    const old = (await s.server.deps.market.version(ID, '1.0.0')).sha256;
    const check = async (sha256: string) =>
      (
        await reader.call<{ updates: { revoked: string | null; latest: unknown }[] }>(
          'POST',
          '/v1/market/updates',
          { installed: [{ id: ID, sha256 }] },
        )
      ).body.updates;

    expect(await check(old)).toMatchObject([{ revoked: null, latest: null }]);
    await s.server.deps.market.approve(ID, '1.1.0');
    expect(await check(old)).toMatchObject([{ latest: { version: '1.1.0' } }]);
    expect(await check('someone elses build')).toEqual([]);

    await s.server.deps.market.revoke(ID, '1.0.0', 'Leaks data');
    expect(await check(old)).toMatchObject([
      { revoked: 'Leaks data', latest: { version: '1.1.0' } },
    ]);
    await s.server.deps.market.revoke(ID, null, 'Gone');
    expect((await reader.call('GET', `/v1/market/extensions/${ID}`)).status).toBe(404);
  });

  it('rejects with a reason, and limits how many may wait', async () => {
    await publish(extensionPackage(ID, '2.0.0'));
    await s.server.deps.market.reject(ID, '2.0.0', 'Does too much');
    expect((await s.server.deps.market.mine(devId))[0]).toMatchObject({
      status: 'rejected',
      reason: 'Does too much',
    });
    await expect(s.server.deps.market.approve(ID, '2.0.0')).rejects.toThrow('not waiting');
    for (let i = 1; i <= 5; i++) await publish(extensionPackage(ID, `3.0.${String(i)}`));
    const full = await publish(extensionPackage(ID, '4.0.0'));
    expect(full.body.error?.message).toContain('waiting');
  });

  it('takes a deleted account out of reviews, counts and tokens', async () => {
    await s.server.deps.market.forget(devId);
    expect((await publish(extensionPackage(ID, '9.0.0'))).status).toBe(401);
    expect(await s.server.deps.market.publisherOf(devId)).toBeUndefined();
  });
});

describe('the saved layout', () => {
  const layout = { sidebar: [{ id: 'a', views: ['x', 'y'] }], panel: [] };
  it('keeps one document per person, and counts saves', async () => {
    const dev = await s.signIn('layout@example.com');
    const reader = await s.signIn('other@example.com');
    expect((await dev.call('GET', '/v1/layout')).body).toEqual({ rev: 0, layout: null });
    expect((await dev.call('PUT', '/v1/layout', { layout })).body).toEqual({ rev: 1 });
    expect((await dev.call('PUT', '/v1/layout', { layout })).body).toEqual({ rev: 2 });
    expect((await dev.call('GET', '/v1/layout')).body).toEqual({ rev: 2, layout });
    expect((await reader.call('GET', '/v1/layout')).body).toEqual({ rev: 0, layout: null });
  });

  it('refuses what is not a layout', async () => {
    const dev = await s.signIn('layout@example.com');
    expect((await dev.call('PUT', '/v1/layout', { layout: { sidebar: 1 } })).status).toBe(400);
    expect((await dev.call('PUT', '/v1/layout', { layout: { ...layout, more: 1 } })).status).toBe(
      400,
    );
  });
});

describe('saved assistant conversations', () => {
  const data = { title: 'Exams', messages: [], entries: [] };
  it('keeps the newest change, per person, and remembers deletions', async () => {
    const dev = await s.signIn('chats@example.com');
    const other = await s.signIn('other-chats@example.com');
    await dev.call('PUT', '/v1/assistant/threads/a', { changedAt: 5, data });
    await dev.call('PUT', '/v1/assistant/threads/a', {
      changedAt: 3,
      data: { ...data, title: 'Older' },
    });
    expect((await dev.call('GET', '/v1/assistant/threads/a')).body).toEqual({ changedAt: 5, data });
    expect((await other.call('GET', '/v1/assistant/threads/a')).status).toBe(404);
    expect((await other.call('GET', '/v1/assistant/threads')).body).toEqual({ threads: [] });
    expect((await dev.call('GET', '/v1/account/export')).body).toMatchObject({
      conversations: [data],
    });
    await dev.call('DELETE', '/v1/assistant/threads/a?at=9');
    expect((await dev.call('GET', '/v1/assistant/threads')).body).toEqual({
      threads: [{ id: 'a', changedAt: 9, deleted: true }],
    });
    expect((await dev.call('GET', '/v1/assistant/threads/a')).status).toBe(404);
    expect(
      (await dev.call('PUT', '/v1/assistant/threads/b', { changedAt: 1, data: {} })).status,
    ).toBe(400);
  });
});
