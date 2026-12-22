// A real packaged extension, installed into the web runtime over the real data service.
import '../src/platform/pageGlobals.js';
import { buildHandlers } from '@synqroy/app/data/handlers';
import { handleCall } from '@synqroy/app/data/rpc';
import { DataService } from '@synqroy/app/data/service';
import type { HostLike } from '@synqroy/app/extensions/supervisor';
import type { ExtensionInfoDto, PendingInstallDto } from '@synqroy/app/ipc/contract';
import { ApiError, type ApiClient } from '@synqroy/api-client';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  extensionsDomain,
  installedList,
  relayTransport,
  viewPages,
  webPlatform,
  WebRuntime,
} from '../src/extensions.js';
import { newKey, secretCipher } from '../src/platform/cipher.js';
import { prepare } from '../src/platform/db.js';

beforeAll(() => prepare({ memory: true }));

const chx = readFileSync(
  new URL('../../../extensions/indian-holidays/indian-holidays-1.1.0.chx', import.meta.url),
);

describe('extensions in the browser', () => {
  it('installs a package, starts it and removes it', async () => {
    const service = new DataService({
      dir: '/synqroy',
      appVersion: '0.0.0',
      platform: 'web',
      systemZone: 'UTC',
      onChange: () => undefined,
    });
    const handlers = buildHandlers(service);
    const started: string[] = [];
    const removed: string[] = [];
    const saved: { id: string; data: Record<string, unknown> }[] = [];
    const posted: unknown[] = [];
    let main = '';
    const server = () =>
      ({
        removeInstallation: (id: string) => Promise.resolve(void removed.push(id)),
        saveInstallation: (id: string, data: Record<string, unknown>) =>
          Promise.resolve(void saved.push({ id, data })),
        lease: () => Promise.resolve({ granted: true }),
      }) as unknown as ApiClient;
    const key = await newKey();
    const runtime = new WebRuntime(
      {
        platform: webPlatform({
          server,
          createHost: (request): HostLike => {
            started.push(request.id);
            main = request.main;
            return {
              pid: () => 0,
              post: (m) => posted.push(m),
              onMessage: () => undefined,
              onClosed: () => undefined,
              destroy: () => undefined,
            };
          },
          cipher: secretCipher(() => Promise.resolve(key)),
          notify: () => undefined,
          openExternal: () => undefined,
          onSleep: () => undefined,
        }),
        call: (channel, params) => Promise.resolve(handleCall(handlers, channel, params)),
        safeMode: false,
        openItem: () => undefined,
        emit: () => undefined,
        server,
      },
      () => Promise.resolve({ size: chx.length, bytes: () => Promise.resolve(chx) }),
    );
    await runtime.start();
    const extensions = extensionsDomain(runtime);
    const call = async <T>(channel: string, params: unknown): Promise<T> => {
      const r = await extensions(channel, params);
      if (!r.ok) throw new Error(r.error.message);
      return r.value as T;
    };

    const { pending } = await call<{ pending: PendingInstallDto }>('extensions.pickPackage', {
      kind: 'zip',
    });
    expect(pending.id).toBe('synqroy.indian-holidays');
    await call('extensions.install', {
      token: pending.token,
      capabilities: pending.required,
      origins: pending.origins,
      manageOwnItems: true,
    });
    const list = await call<ExtensionInfoDto[]>('extensions.list', {});
    expect(list.map((e) => [e.id, e.status])).toEqual([[pending.id, 'active']]);
    expect(installedList(runtime)().map((e) => e.id)).toEqual([pending.id]);
    await expect.poll(() => started).toEqual([pending.id]);
    expect(main).toBe('dist/extension.js');
    expect(await runtime.manager.readPackageFile(pending.id, main)).toBeDefined();
    expect((await call<{ views: unknown[] }>('extensions.ui', {})).views).toEqual([]);
    // It declares no views, so none can be asked for.
    expect(await viewPages(runtime, '')(pending.id, 'main')).toBeNull();
    expect(await call('extensions.pickPackage', { kind: 'folder' })).toEqual({ pending: null });

    await call('extensions.uninstall', { id: pending.id, deleteItems: true });
    expect(await call('extensions.list', {})).toEqual([]);
    await expect.poll(() => removed).toEqual([pending.id]);
    // The account was told what was installed, and how it was approved.
    expect(saved[0]).toMatchObject({
      id: pending.id,
      data: { name: 'Indian holidays', enabled: true, manageOwnItems: true },
    });
    runtime.stop();
    service.close();
  });

  it('installs what the account has installed elsewhere, with the approval it already has', async () => {
    const service = new DataService({
      dir: '/synqroy-restore',
      appVersion: '0.0.0',
      platform: 'web',
      systemZone: 'UTC',
      onChange: () => undefined,
    });
    const handlers = buildHandlers(service);
    const started: string[] = [];
    let records: { id: string; data: Record<string, unknown> }[] = [];
    const server = () =>
      ({
        installations: () => Promise.resolve({ installations: records }),
        saveInstallation: () => Promise.resolve(),
        removeInstallation: () => Promise.resolve(),
        lease: () => Promise.resolve({ granted: true }),
      }) as unknown as ApiClient;
    const key = await newKey();
    const runtime = new WebRuntime(
      {
        platform: webPlatform({
          server,
          createHost: (request): HostLike => {
            started.push(request.id);
            return {
              pid: () => 0,
              post: () => undefined,
              onMessage: () => undefined,
              onClosed: () => undefined,
              destroy: () => undefined,
            };
          },
          cipher: secretCipher(() => Promise.resolve(key)),
          notify: () => undefined,
          openExternal: () => undefined,
          onSleep: () => undefined,
        }),
        call: (channel, params) => Promise.resolve(handleCall(handlers, channel, params)),
        safeMode: false,
        openItem: () => undefined,
        emit: () => undefined,
        server,
      },
      () => Promise.resolve({ size: chx.length, bytes: () => Promise.resolve(chx) }),
    );
    await runtime.start();
    // The marketplace hands over the same package the account's other device installed.
    const fromStore = () =>
      runtime.manager.stage({ kind: 'zip', data: Buffer.from(chx), fromStore: true });
    vi.spyOn(runtime.store, 'stage').mockImplementation(fromStore);
    const staged = await fromStore();
    if (!staged.ok) throw new Error('could not stage');
    const { id, required, optional } = staged.value;
    runtime.manager.cancel(staged.value.token);

    // Nothing recorded as approved: it asks for more than was agreed, so it is left alone.
    records = [{ id, data: { name: 'X', version: '1.1.0', enabled: true, capabilities: [] } }];
    if (required.length > 0) {
      expect(await runtime.restoreFromAccount()).toEqual([]);
      expect(runtime.manager.ids()).toEqual([]);
    }

    records = [
      {
        id,
        data: {
          name: 'X',
          version: '1.1.0',
          enabled: false,
          capabilities: [...required, ...optional],
        },
      },
    ];
    expect(await runtime.restoreFromAccount()).toEqual([id]);
    expect(runtime.manager.list().map((e) => [e.id, e.status])).toEqual([[id, 'disabled']]);
    // Already here: nothing more to do.
    expect(await runtime.restoreFromAccount()).toEqual([]);
    runtime.stop();
    service.close();
  });

  it('sends requests through the signed-in server', async () => {
    const request = {
      url: new URL('https://api.example.com/x'),
      method: 'POST',
      headers: { accept: 'text/plain' },
      body: 'hi',
      ip: '93.184.215.14',
      signal: new AbortController().signal,
      maxBytes: 100,
    };
    await expect(relayTransport(() => undefined)(request)).rejects.toThrow('signed_out');
    const asked: unknown[] = [];
    const answering = (extFetch: ApiClient['extFetch']) =>
      relayTransport(() => ({ extFetch }) as unknown as ApiClient)(request);
    const ok = await answering((body) => {
      asked.push(body);
      return Promise.resolve({ status: 200, headers: {}, body: btoa('yo') });
    });
    expect(new TextDecoder().decode(ok.body)).toBe('yo');
    expect(asked).toEqual([
      {
        url: 'https://api.example.com/x',
        method: 'POST',
        headers: { accept: 'text/plain' },
        body: btoa('hi'),
      },
    ]);
    await expect(
      answering(() => Promise.reject(new ApiError(502, 'UPSTREAM_TOO_LARGE', 'x'))),
    ).rejects.toThrow('too_large');
    await expect(
      answering(() => Promise.resolve({ status: 200, headers: {}, body: btoa('y'.repeat(101)) })),
    ).rejects.toThrow('too_large');
  });
});
