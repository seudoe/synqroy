/**
 * The worker runtime: talks to the host, builds `ctx` and calls `activate`. Your bundle's entry is:
 *
 * ```ts
 * import * as extension from './extension.js';
 * import { runExtension } from '@synqroy/sdk/runtime';
 * runExtension(extension);
 * ```
 */
import { createApi, createEvents, type Handlers } from './api.js';
import type { ExtensionContext, ExtensionModule } from './context.js';
import { createRpc, ENVELOPE } from './rpc.js';

export const API_MAJOR = 1;

/** The worker's messaging, injectable so tests need no worker. */
export interface WorkerScope {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

interface Activation {
  reason?: string;
  extension?: ExtensionContext['extension'];
  mount?: ExtensionContext['mount'];
}

const describe = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));

export function runExtension(
  module: ExtensionModule,
  scope: WorkerScope = globalThis as unknown as WorkerScope,
): void {
  const rpc = createRpc((m) => {
    scope.postMessage(m);
  });
  const report = (e: unknown): void => {
    rpc.call('log.error', { message: describe(e).slice(0, 2000) }).catch(() => undefined);
  };
  const events = createEvents(report);
  const handlers: Handlers = { commands: new Map(), jobs: new Map(), views: new Map() };
  const api = createApi(rpc.call, events, handlers);
  const subscriptions: ExtensionContext['subscriptions'] = [];
  const jobs = new Set<AbortController>();
  let started: (ok: boolean) => void = () => undefined;
  const activated = new Promise<boolean>((r) => {
    started = r;
  });

  let activating = false;
  const activate = async (p: Activation): Promise<void> => {
    if (activating) return;
    activating = true;
    const extension = p.extension ?? {
      id: '',
      version: '0.0.0',
      mode: 'production' as const,
      apiVersion: `${String(API_MAJOR)}.0.0`,
    };
    if (Number(extension.apiVersion.split('.')[0]) !== API_MAJOR) {
      report(`API_VERSION_UNSUPPORTED: the app speaks ${extension.apiVersion}.`);
      started(false);
      return;
    }
    const at = Date.now();
    try {
      await module.activate({
        extension,
        api,
        subscriptions,
        mount: p.mount ?? null,
        activationReason: p.reason ?? 'unknown',
      });
      const ms = Date.now() - at;
      if (ms > 2000 && extension.mode === 'development') {
        api.log.warn(`activate() took ${String(ms)} ms; keep it under 2000 ms.`);
      }
      started(true);
    } catch (e) {
      report(e);
      // Tells the host, which puts the previous version back after a failed update.
      rpc.call('lifecycle.failed', { message: describe(e).slice(0, 500) }).catch(() => undefined);
      started(false);
    }
  };

  const deactivate = async (): Promise<void> => {
    for (const c of jobs) c.abort();
    await events.deactivate.fire(undefined);
    try {
      await module.deactivate?.();
    } catch (e) {
      report(e);
    }
    for (const d of subscriptions.splice(0).reverse()) {
      try {
        d.dispose();
      } catch (e) {
        report(e);
      }
    }
  };

  /** Work that arrives early waits for `activate` to finish. */
  const whenReady = (fn: () => unknown): void => {
    void activated.then(async (ok) => {
      if (!ok) return;
      try {
        await fn();
      } catch (e) {
        report(e);
      }
    });
  };

  const missing = (what: string): void => {
    api.log.warn(`No handler for ${what}. Register it inside activate().`);
  };

  const runJob = async (id: string): Promise<void> => {
    const handler = handlers.jobs.get(id);
    if (handler === undefined) {
      missing(`job ${id}`);
      return;
    }
    const controller = new AbortController();
    jobs.add(controller);
    try {
      await handler({ id, signal: controller.signal });
    } finally {
      jobs.delete(controller);
    }
  };

  const on: Record<string, (payload: never) => void> = {
    'host.ping': () => {
      rpc.call('lifecycle.heartbeat').catch(() => undefined);
    },
    activate: (p: Activation) => void activate(p),
    deactivate: () => void deactivate(),
    'command.run': (p: { id: string; args?: unknown[] }) => {
      whenReady(() => {
        const handler = handlers.commands.get(p.id);
        if (handler !== undefined) return handler(...(p.args ?? []));
        missing(`command ${p.id}`);
        return undefined;
      });
    },
    'job.run': (p: { id: string }) => {
      whenReady(() => runJob(p.id));
    },
    'view.message': (p: { viewId: string; message: unknown }) => {
      whenReady(() => handlers.views.get(p.viewId)?.(p.message));
    },
    'items.changed': (p: { cursor: number }) => void events.items.fire({ cursor: p.cursor }),
    'permissions.changed': (p: { capabilities: never[] }) =>
      void events.permissions.fire({ capabilities: p.capabilities }),
    'settings.changed': (p: { key: string; value: unknown }) => void events.settings.fire(p),
    'storage.changed': () => void events.storage.fire(undefined),
    'lifecycle.suspend': () => void events.suspend.fire(undefined),
    'lifecycle.resume': () => void events.resume.fire(undefined),
  };

  scope.onmessage = ({ data }) => {
    if (rpc.receive(data)) return;
    const m = data as { v?: unknown; event?: unknown; payload?: unknown } | null;
    if (m?.v !== ENVELOPE || typeof m.event !== 'string') return;
    if (Object.hasOwn(on, m.event)) on[m.event]?.((m.payload ?? {}) as never);
  };

  rpc.call('lifecycle.ready').catch(() => undefined);
}
