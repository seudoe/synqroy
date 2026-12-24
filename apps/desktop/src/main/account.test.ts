/**
 * Two desktops against the real server, each with its own database: sign in, join, sync, sign out.
 * The server is started as its own process, so build it first (`pnpm build`); skipped otherwise.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildHandlers } from '@synqroy/app/data/handlers';
import { handleCall } from '@synqroy/app/data/rpc';
import { DataService } from '@synqroy/app/data/service';
import { AccountController, serverAddress, type DeviceHooks } from '@synqroy/app/control/account';
import { loopbackSignIn, sessionFile } from './signIn.js';

const SERVER = fileURLToPath(new URL('../../../backend/dist/server.js', import.meta.url));
const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'synqroy-account-'));
  dirs.push(dir);
  return dir;
};

let child: ChildProcess;
let url: string;
let output = '';

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** What the person does in the browser: type the address, then the code from the server window. */
async function browse(authorizeUrl: string, email: string): Promise<void> {
  const form = (path: string, fields: Record<string, string>) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams(fields),
    });
  const page = await (await fetch(authorizeUrl)).text();
  const flow = /name="flow" value="([^"]+)"/.exec(page)?.[1] ?? '';
  const seen = output.length;
  await form('/v1/desktop/email', { flow, email });
  const otp = await vi.waitFor(() => {
    const code = /Sign-in code for [^:]+: (\d+)/.exec(output.slice(seen))?.[1];
    if (code === undefined) throw new Error('no code yet');
    return code;
  });
  const done = await form('/v1/desktop/verify', { flow, email, otp });
  const back = await fetch(done.headers.get('location') ?? '');
  expect(back.status).toBe(200);
}

function device(name: string, hooks?: DeviceHooks) {
  const dir = temp();
  const svc = new DataService({
    dir,
    appVersion: '0.0.0',
    platform: 'test',
    systemZone: 'UTC',
    onChange: () => undefined,
  });
  const handlers = buildHandlers(svc);
  const opened: string[] = [];
  const file = join(dir, 'account.json');
  const account = new AccountController({
    call: (channel, params) =>
      Promise.resolve(handleCall(handlers, channel, structuredClone(params))),
    session: sessionFile(file, {
      available: () => Promise.resolve(true),
      encrypt: (s) => Promise.resolve(Buffer.from(`sealed:${s}`)),
      decrypt: (b) => Promise.resolve(b.toString().slice('sealed:'.length)),
    }),
    authorize: loopbackSignIn((u) => {
      opened.push(u);
      return Promise.resolve();
    }),
    ...(hooks === undefined ? {} : { device: hooks }),
    deviceName: name,
    platform: 'test',
    defaultServer: url,
    onState: () => undefined,
  });
  const signIn = async (email: string) => {
    await account.start();
    await account.signIn(url);
    await browse(opened.at(-1) ?? '', email);
  };
  const add = (title: string) => {
    const r = svc.itemsCreate({
      draft: {
        title,
        semanticType: 'event',
        temporal: {
          shape: 'interval',
          start: '2026-12-10T09:00:00Z',
          startZone: 'UTC',
          end: '2026-12-10T10:00:00Z',
          endZone: 'UTC',
        },
      },
    });
    if (!r.ok) throw new Error(r.error.message);
    return r.value;
  };
  const titles = (): string[] =>
    svc.db
      .all('SELECT title FROM items WHERE deleted_at IS NULL ORDER BY title')
      .map((r) => String(r.title));
  const settle = async () => {
    await account.syncNow();
    await account.syncNow();
    expect(account.state().error).toBeNull();
  };
  return { svc, account, signIn, add, titles, settle, file };
}

it('says so, and opens no browser tab, when no server answers', async () => {
  const d = device('lonely');
  await d.account.start();
  await expect(d.account.signIn('http://127.0.0.1:9')).rejects.toThrow('pnpm start:local');
  expect(d.account.state().phase).toBe('signedOut');
});

it('offers the built-in server again after signing out of another one', async () => {
  const d = device('moved');
  await sessionFile(d.file, {
    available: () => Promise.resolve(true),
    encrypt: (s) => Promise.resolve(Buffer.from(`sealed:${s}`)),
    decrypt: (b) => Promise.resolve(b.toString().slice('sealed:'.length)),
  }).save({ server: 'http://127.0.0.1:9', userId: 'u', email: 'a@b.c', refreshToken: 'r' });
  await d.account.start();
  expect(d.account.state().server).toBe('http://127.0.0.1:9');
  await d.account.signOut();
  expect(d.account.state().server).toBe(url);
  d.account.stop();
});

it('accepts https and local servers only', () => {
  expect(serverAddress('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
  expect(serverAddress('https://synqroy.example.com/x')).toBe('https://synqroy.example.com');
  expect(serverAddress('http://synqroy.example.com')).toBeUndefined();
  expect(serverAddress('nonsense')).toBeUndefined();
});

describe.skipIf(!existsSync(SERVER))('desktop sync against the real server', () => {
  const devices: ReturnType<typeof device>[] = [];
  const make = (name: string) => {
    const d = device(name);
    devices.push(d);
    return d;
  };

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${String(port)}`;
    const cwd = temp();
    child = spawn(process.execPath, [SERVER], {
      cwd,
      env: { ...process.env, SYNQROY_PORT: String(port), SYNQROY_DATA_DIR: cwd, GROQ_API_KEY: '' },
    });
    child.stdout?.on('data', (d) => (output += String(d)));
    child.stderr?.on('data', (d) => (output += String(d)));
    await vi.waitFor(
      () => {
        if (!output.includes('Synqroy server on')) throw new Error(`not started: ${output}`);
      },
      { timeout: 20_000 },
    );
  }, 30_000);

  afterAll(async () => {
    for (const d of devices) {
      d.account.stop();
      d.svc.close();
    }
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await gone;
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may hold database files briefly.
      }
    }
  });

  it('uploads one device, downloads to another and keeps them in step', async () => {
    const a = make('Laptop');
    const folder = a.svc.directoriesCreate({ parentId: null, name: 'Work' });
    if (!folder.ok) throw new Error(folder.error.message);
    const first = a.add('Standup');
    a.svc.itemsDelete({ ids: [a.add('Thrown away').id] });

    await a.signIn('me@example.com');
    expect(a.account.state().phase).toBe('choose');
    await a.account.choose('merge');
    await a.settle();
    expect(a.account.state()).toMatchObject({ phase: 'signedIn', pending: 0, problems: 0 });
    // The refresh token is never written as it is.
    expect(readFileSync(a.file, 'utf8')).not.toContain('sealed:');

    const b = make('Desktop');
    await b.signIn('me@example.com');
    expect(b.account.state().phase).toBe('signedIn');
    await b.settle();
    expect(b.titles()).toEqual(['Standup']);

    b.add('Review');
    const edit = b.svc.itemsUpdate({ id: first.id, changes: { title: 'Daily standup' } });
    expect(edit.ok).toBe(true);
    await b.settle();
    await a.settle();
    expect(a.titles()).toEqual(['Daily standup', 'Review']);

    // Both change the same title while apart: the later push wins and says what it replaced.
    a.svc.itemsUpdate({ id: first.id, changes: { title: 'From the laptop' } });
    b.svc.itemsUpdate({ id: first.id, changes: { title: 'From the desktop' } });
    await a.settle();
    await b.settle();
    await a.settle();
    expect(a.titles()).toEqual(b.titles());
    expect(b.titles()).toContain('From the desktop');
    const issues = await b.account.issues();
    expect(issues.conflicts[0]).toMatchObject({ field: 'title', lost: 'From the laptop' });
    await b.account.dismiss(issues.conflicts[0]?.id ?? '');
    expect((await b.account.issues()).conflicts).toEqual([]);

    expect((await a.account.devices()).devices.map((d) => d.name).sort()).toEqual([
      'Desktop',
      'Laptop',
    ]);

    // Signed out, changes wait; signing back in to the same account sends them.
    await a.account.signOut();
    a.add('Made offline');
    await a.signIn('me@example.com');
    expect(a.account.state().phase).toBe('signedIn');
    await a.settle();
    await b.settle();
    expect(b.titles()).toContain('Made offline');

    // Removing a device with erase empties it.
    const other = (await a.account.devices()).devices.find((d) => d.name === 'Desktop');
    await a.account.removeDevice(other?.id ?? '', true);
    await b.account.syncNow();
    await vi.waitFor(() => {
      expect(b.titles()).toEqual([]);
    });
    expect(b.account.state().phase).toBe('signedOut');
  }, 60_000);

  it('can replace what is on a device with the account, and delete the account', async () => {
    const a = make('One');
    const item = a.add('In the account');
    const outer = a.svc.directoriesCreate({ parentId: null, name: 'Outer' });
    if (!outer.ok) throw new Error(outer.error.message);
    a.svc.directoriesCreate({ parentId: outer.value.id, name: 'Inner' });
    const reminder = a.svc.itemsSetAlerts({
      id: item.id,
      alerts: [
        {
          id: '01a25fcd-6742-7024-b0a5-f5a081a381f8',
          itemId: item.id,
          trigger: { type: 'relative', anchor: 'start', offset: '-PT10M' },
          source: 'user',
          channels: ['desktop'],
          persistent: false,
          enabled: true,
        } as never,
      ],
    });
    expect(reminder.ok).toBe(true);
    await a.signIn('two@example.com');
    await a.account.choose('merge');
    await a.settle();

    const b = make('Two');
    b.add('Only here');
    await b.signIn('two@example.com');
    await b.account.choose('replace');
    await b.settle();
    expect(b.titles()).toEqual(['In the account']);
    const count = (sql: string) => Number(b.svc.db.get(sql)?.n);
    expect(count('SELECT COUNT(*) AS n FROM directories WHERE parent_id IS NOT NULL')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM alerts')).toBe(1);
    expect(a.account.state().problems).toBe(0);

    const c = make('Three');
    c.add('Mine');
    await c.signIn('two@example.com');
    await c.account.choose('later');
    expect(c.account.state().phase).toBe('signedOut');
    expect(c.titles()).toEqual(['Mine']);

    const extension = {
      id: 'acme.sync',
      name: 'Acme',
      version: '1.0.0',
      enabled: true,
      capabilities: [],
    };
    expect(await a.account.otherExtensions([extension])).toEqual([]);
    expect(await b.account.otherExtensions([])).toEqual([
      { id: 'acme.sync', name: 'Acme', version: '1.0.0' },
    ]);
    expect(await a.account.exportAccount()).toContain('In the account');
    await a.account.deleteAccount('two@example.com');
    expect(a.account.state().phase).toBe('signedOut');
    expect(a.titles()).toEqual(['In the account']);
  }, 60_000);
  it('can overwrite the account with this device, and every other device starts again', async () => {
    const a = make('Holder');
    a.add('Old account data');
    await a.signIn('overwrite@example.com');
    await a.account.choose('merge');
    await a.settle();

    const b = make('Newcomer');
    b.add('Mine');
    await b.signIn('overwrite@example.com');
    expect(b.account.state().phase).toBe('choose');
    expect(b.account.state().device).toBeUndefined();
    await b.account.choose('overwrite');
    await b.settle();
    // The other device was told to start again and now holds only what the newcomer uploaded.
    await a.settle();
    expect(a.titles()).toEqual(['Mine']);
    expect(b.titles()).toEqual(['Mine']);
  }, 60_000);

  it('on a desktop that has not chosen yet, a sign-in asks to become the remote account', async () => {
    const requested: string[] = [];
    const d = device('Fresh', {
      mode: () => 'none',
      localExists: () => false,
      request: (op) => requested.push(op),
    });
    devices.push(d);
    expect(d.account.state().device).toEqual({
      mode: 'none',
      localExists: false,
      remoteEmpty: null,
    });
    await d.signIn('fresh@example.com');
    await d.settle();
    expect(requested).toEqual(['adoptGate']);
  }, 60_000);

  it('on a desktop that has not chosen yet, data brought along is offered a choice', async () => {
    const requested: string[] = [];
    const d = device('Carried', {
      mode: () => 'none',
      localExists: () => true,
      request: (op) => requested.push(op),
    });
    devices.push(d);
    d.add('From my local account');
    await d.signIn('carried@example.com');
    // The account is new, so the choice can say it has nothing yet.
    expect(d.account.state().phase).toBe('choose');
    expect(d.account.state().device?.remoteEmpty).toBe(true);
    expect(requested).toEqual([]);
    await d.account.choose('merge');
    await d.settle();
    expect(requested).toEqual(['adoptGate']);
    expect(d.titles()).toEqual(['From my local account']);
  }, 60_000);

  it('brings back what was restored elsewhere after the trash was emptied here', async () => {
    const a = make('Emptier');
    const folder = a.svc.directoriesCreate({ parentId: null, name: 'Old' });
    if (!folder.ok) throw new Error(folder.error.message);
    const item = a.add('Filed');
    expect(a.svc.itemsMove({ ids: [item.id], directoryId: folder.value.id }).ok).toBe(true);
    const alerts = [
      {
        id: '01a25fcd-6742-7024-b0a5-f5a081a381f9',
        itemId: item.id,
        trigger: { type: 'relative', anchor: 'start', offset: '-PT10M' },
        source: 'user',
        channels: ['desktop'],
        persistent: false,
        enabled: true,
      } as never,
    ];
    expect(a.svc.itemsSetAlerts({ id: item.id, alerts }).ok).toBe(true);
    await a.signIn('trash@example.com');
    await a.account.choose('merge');
    await a.settle();
    const b = make('Restorer');
    await b.signIn('trash@example.com');
    await b.settle();

    // The laptop trashes the folder and empties the trash; the other device has not heard yet.
    expect(a.svc.directoriesDelete({ id: folder.value.id }).ok).toBe(true);
    await a.settle();
    a.svc.trashPurge({});
    expect(b.svc.itemsUpdate({ id: item.id, changes: { title: 'Renamed' } }).ok).toBe(true);
    await b.settle();
    // The delete wins over the rename, which is listed as a conflict.
    expect((await b.account.issues()).conflicts).toHaveLength(1);
    await a.settle();

    // Restored there, it comes back here whole, reminder included.
    expect(b.svc.directoriesRestore({ id: folder.value.id }).ok).toBe(true);
    await b.settle();
    await a.settle();
    expect(a.titles()).toEqual(['Filed']);
    expect(b.titles()).toEqual(['Filed']);
    expect(Number(a.svc.db.get('SELECT COUNT(*) AS n FROM alerts')?.n)).toBe(1);
  }, 60_000);
});
