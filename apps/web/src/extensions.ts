/**
 * Extensions in the browser: the same runtime as the desktop, with a sandboxed frame instead of a
 * hidden window and the signed-in server making network requests. Packages install from a file.
 * Views are handed to a sandboxed frame as one document; background jobs run only while a tab is
 * open.
 */
import './platform/pageGlobals.js';
import type { ApiClient } from '@synqroy/api-client';
import { ApiError } from '@synqroy/api-client';
import { handleExtensionsIpc } from '@synqroy/app/extensions/ipc';
import { ExtensionRuntime, type Platform, type RuntimeDeps } from '@synqroy/app/extensions/runtime';
import type { PendingInstallDto } from '@synqroy/app/ipc/contract';
import { err, ok, type Result } from '@synqroy/core';
import type { Transport } from '@synqroy/host/network';
import type { Handle } from './bridge.js';
import { Buffer } from './platform/buffer.js';
import { viewDocument } from './viewDocument.js';
import { APP_VERSION } from './version.js';

const MAX_PACKAGE_BYTES = 60 * 1024 * 1024;
/**
 * A browser cannot look up addresses. The server that makes the request resolves the name and
 * refuses private ones, so the broker is handed a public placeholder here.
 */
const SERVER_CHECKS_THE_ADDRESS = '93.184.215.14';

export function relayTransport(server: () => ApiClient | undefined): Transport {
  return async (request) => {
    const api = server();
    if (api === undefined) throw new Error('signed_out');
    const { body } = request;
    try {
      const answer = await api.extFetch(
        {
          url: request.url.href,
          method: request.method,
          headers: { ...request.headers },
          ...(body === undefined ? {} : { body: Buffer.from(body as string).toString('base64') }),
        },
        request.signal,
      );
      const bytes = Buffer.from(answer.body, 'base64');
      if (bytes.length > request.maxBytes) throw new Error('too_large');
      return { status: answer.status, headers: answer.headers, body: bytes };
    } catch (e) {
      if (e instanceof ApiError && e.code === 'UPSTREAM_TOO_LARGE') {
        throw new Error('too_large', { cause: e });
      }
      throw e;
    }
  };
}

export interface WebPlatformDeps {
  readonly server: () => ApiClient | undefined;
  readonly createHost: Platform['createHost'];
  readonly cipher: Platform['cipher'];
  readonly notify: Platform['notify'];
  readonly openExternal: Platform['openExternal'];
  readonly onSleep: Platform['onSleep'];
}

export function webPlatform(deps: WebPlatformDeps): Platform {
  return {
    ...deps,
    appVersion: APP_VERSION,
    root: '/extensions',
    memoryOf: () => undefined,
    resolve: () => Promise.resolve([SERVER_CHECKS_THE_ADDRESS]),
    transport: relayTransport(deps.server),
    environment: () => ({
      platform: 'web',
      locale: navigator.language,
      theme:
        typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark',
    }),
    online: () => navigator.onLine,
    onAc: () => true,
    log: () => undefined,
  };
}

export type PickPackage = () => Promise<{ size: number; bytes: () => Promise<Uint8Array> } | null>;

export class WebRuntime extends ExtensionRuntime {
  constructor(
    deps: RuntimeDeps,
    private readonly pick: PickPackage,
  ) {
    super(deps);
  }

  async pickPackage(
    kind: 'zip' | 'folder' | 'startup',
  ): Promise<Result<PendingInstallDto | null, { code: string; message: string }>> {
    if (kind !== 'zip') return ok(null);
    const file = await this.pick();
    if (file === null) return ok(null);
    if (file.size > MAX_PACKAGE_BYTES) {
      return err({ code: 'VALIDATION_FAILED', message: 'The package is too large.' });
    }
    return this.manager.stage({ kind: 'zip', data: Buffer.from(await file.bytes()) });
  }
}

/** The page of a declared view as one document, or null when it may not be shown. */
export const viewPages =
  (runtime: ExtensionRuntime, bootstrap: string) =>
  async (extensionId: string, viewId: string): Promise<string | null> => {
    const manifest = runtime.manager.manifestOf(extensionId);
    const view = manifest?.contributes.views.find((v) => v.id === viewId);
    if (view === undefined || !runtime.manager.isRunnable(extensionId)) return null;
    const read = (path: string) => runtime.manager.readPackageFile(extensionId, path);
    return viewDocument(view.entry, read, bootstrap);
  };

export function extensionsDomain(runtime: ExtensionRuntime): Handle {
  return (channel, params) => handleExtensionsIpc(runtime, channel, params);
}

interface InstalledHere {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  capabilities: readonly string[];
}

/** What the account page lists as installed here. */
export const installedList = (runtime: ExtensionRuntime) => (): InstalledHere[] =>
  runtime.manager
    .list()
    .filter((e) => !e.dev)
    .map((e) => ({
      id: e.id,
      name: e.name,
      version: e.version,
      enabled: e.status === 'active',
      capabilities: e.approved,
    }));
