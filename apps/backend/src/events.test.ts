import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { builder, item } from '../test/fixtures.js';
import { startServer } from '../test/harness.js';
import { allUsers, forUser } from './data/user.js';
import { openSqlite } from './storage/sqlite.js';
import { SCHEMA } from './storage/schema.js';
import { pull } from './sync.js';

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  s = await startServer({
    LINKEDIN_CLIENT_ID: 'id',
    LINKEDIN_CLIENT_SECRET: 'secret',
    GITHUB_CLIENT_ID: 'gid',
    GITHUB_CLIENT_SECRET: 'gsecret',
  });
});
afterAll(async () => {
  await s.stop();
});

describe('change notices', () => {
  it('tells the other device, not the one that wrote', async () => {
    const a = await s.signIn('events@example.com', 'A');
    const b = await s.signIn('events@example.com', 'B');
    const open = new AbortController();
    const response = await s.request('/v1/sync/events', {
      headers: { authorization: `Bearer ${b.accessToken}` },
      signal: open.signal,
    });
    const reader = response.body?.getReader();
    const next = async () =>
      new TextDecoder().decode((await reader?.read())?.value as Uint8Array | undefined);
    expect(await next()).toContain('event: ready');
    await a.call('POST', '/v1/sync/push', { ops: [builder().createItem(item())] });
    expect(await next()).toContain('event: changed');
    await reader?.cancel();
    open.abort();
  });

  it('asks a device that is too far behind to start over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synqroy-prune-'));
    const db = openSqlite(join(dir, 'p.db'));
    await db.exec(SCHEMA);
    const user = forUser(db, 'u');
    const day = 24 * 3_600_000;
    await user.put({ type: 'alert', key: 'old', entity: null }, 1 * day);
    await user.put({ type: 'alert', key: 'kept', entity: { id: 'kept' } }, 1 * day);
    await allUsers(db).prune(2 * day);
    expect(await pull(user, 0, 10)).toMatchObject({ changes: [{ key: 'kept' }] });
    await user.put({ type: 'alert', key: 'later', entity: null }, 3 * day);
    // Position 0 is a fresh start; a position before the forgotten deletion is not safe.
    expect(await pull(user, 2, 10)).toMatchObject({ changes: [{ key: 'later' }] });
    await user.put({ type: 'alert', key: 'later', entity: null }, 3 * day);
    await allUsers(db).prune(4 * day);
    expect(await pull(user, 2, 10)).toBe('resync');
    // After a wipe, a device holding the old position is told to drop its data; a new one is not.
    await user.resetData();
    expect(await pull(user, 2, 10)).toBe('wiped');
    expect(await pull(user, 0, 10)).toMatchObject({ changes: [] });
    await allUsers(db).prune(1000 * day);
    expect(await pull(user, 2, 10)).toBe('wiped');
    await db.close();
  });
});

describe('provider sign-in', () => {
  it('offers only the configured buttons and sends the browser to the provider', async () => {
    const query = new URLSearchParams({
      code_challenge: 'a'.repeat(43),
      state: 'state-123456',
      redirect_uri: 'synqroy://auth/callback',
      device_name: '<img src=x>',
      platform: 'win32',
    });
    const page = await s.request(`/v1/desktop/authorize?${query.toString()}`);
    const text = await page.text();
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(text).toContain('Continue with LinkedIn');
    expect(text).not.toContain('google');
    expect(text).not.toContain('<img src=x>');
    const flow = /name="flow" value="([^"]+)"/.exec(text)?.[1] ?? '';

    const go = await s.request(`/v1/desktop/social/linkedin?flow=${flow}`);
    expect(go.status).toBe(302);
    expect(go.headers.get('location')).toContain('linkedin.com/oauth');
    expect((await s.request(`/v1/desktop/social/google?flow=${flow}`)).status).toBe(404);
    // GitHub belongs to developers, so people are not offered it.
    expect((await s.request(`/v1/desktop/social/github?flow=${flow}`)).status).toBe(404);
    expect(s.server.deps.devAccounts.socialProviders).toEqual(['github']);
    expect((await s.request(`/v1/desktop/continue?flow=${flow}`)).status).toBe(401);

    const bad = await s.form('/v1/desktop/email', { flow, email: 'nope' });
    expect(bad.status).toBe(400);
    await s.form('/v1/desktop/email', { flow, email: 'wrong@example.com' });
    const wrong = await s.form('/v1/desktop/verify', {
      flow,
      email: 'wrong@example.com',
      otp: '000000',
    });
    expect(wrong.status).toBe(s.codes.get('wrong@example.com') === '000000' ? 303 : 400);
    expect((await s.form('/v1/desktop/email', { flow: 'stale', email: 'a@b.co' })).status).toBe(
      400,
    );
  });

  it('limits how many codes one address can ask for', async () => {
    const query = new URLSearchParams({
      code_challenge: 'a'.repeat(43),
      state: 'state-123456',
      redirect_uri: 'synqroy://auth/callback',
      device_name: 'x',
      platform: 'x',
    });
    const text = await (await s.request(`/v1/desktop/authorize?${query.toString()}`)).text();
    const flow = /name="flow" value="([^"]+)"/.exec(text)?.[1] ?? '';
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await s.form('/v1/desktop/email', { flow, email: 'many@example.com' })).status,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('resetting every account', () => {
  it('reports without deleting, then deletes only what was synced', async () => {
    const db = openSqlite(join(mkdtempSync(join(tmpdir(), 'synqroy-reset-')), 'x.db'));
    await db.exec(SCHEMA);
    const user = forUser(db, 'u1');
    await user.put({ type: 'alert', key: 'a', entity: { id: 'a' } }, 1);
    const { resetUserData } = await import('./resetUserData.js');
    expect(await resetUserData(db, false)).toEqual([{ userId: 'u1', things: 1 }]);
    expect(await pull(user, 0, 10)).toMatchObject({ changes: [{ key: 'a' }] });
    await resetUserData(db, true);
    expect(await pull(user, 0, 10)).toMatchObject({ changes: [] });
    await db.close();
  });
});
