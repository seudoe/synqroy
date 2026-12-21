/**
 * A mock extension host for unit tests (prompt 07 §6.1). It is the real host's rules (routing,
 * permissions, data, rate limits, the network guard) on an in-memory database. Only the outside
 * world is faked: network answers, notifications, the clock and the person answering questions.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  createUuidV7Generator,
  type Capability,
  type DeviceId,
  type Instant,
  type Item,
  type Level,
  type UserId,
} from '@synqroy/core';
import { AuthBroker } from '@synqroy/host/auth';
import { DEFAULT_LIMITS } from '@synqroy/host/config';
import { ContributionRegistry } from '@synqroy/host/contributions';
import { openDb } from '@synqroy/host/db';
import { extError } from '@synqroy/host/errors';
import { ExtData, isDataMethod } from '@synqroy/host/extData';
import * as prefs from '@synqroy/host/extPrefs';
import {
  directoryPaths,
  grantDirectory,
  seedFixture,
  type Fixture,
  type Seeder,
  trashItem,
} from '@synqroy/host/fixtures';
import { AUTH_KEY_PREFIX, mainHandlers } from '@synqroy/host/mainHandlers';
import { migrate } from '@synqroy/host/migrations';
import { loadMocks, mockResolver, mockTransport, type NetworkMock } from '@synqroy/host/mocks';
import { NetworkBroker } from '@synqroy/host/network';
import type { ChangeBatch } from '@synqroy/host/pipeline';
import { listDirectories } from '@synqroy/host/queries';
import { RpcRouter, type ExtState } from '@synqroy/host/router';
import { ExtScheduler, parseDuration, type JobSpec, type JobState } from '@synqroy/host/scheduler';
import { parseItem } from '@synqroy/host/store';
import {
  API_VERSION,
  errorResponse,
  validateManifest,
  type Manifest,
  type RpcErrorCode,
} from '@synqroy/protocol';
import type { SynqroyApi, ExtensionContext } from '@synqroy/sdk';
import { createApi, createEvents, createRpc, type Handlers } from '@synqroy/sdk/testing';

export interface MockOptions {
  /** The manifest, or the path to it. Default: `manifest.json` in the working folder. */
  readonly manifest?: string | Record<string, unknown>;
  /** What the person approved. Default: everything the manifest asks for. */
  readonly capabilities?: readonly Capability[];
  /** Access to folders beyond the extension's own. */
  readonly grants?: readonly { directory: string; level: Level; effect?: 'allow' | 'deny' }[];
  /** Folders and items to start with: an object, or the path to a JSON file. */
  readonly fixture?: string | Fixture;
  readonly network?: { readonly mocks: string | readonly NetworkMock[] };
  /** Where the clock stands. It only moves with `host.clock.advance`. */
  readonly clock?: string;
  readonly zone?: string;
  readonly locale?: string;
  readonly theme?: 'light' | 'dark';
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Answers `api.ai` calls. Without it they fail as when signed out. */
  readonly ai?: (prompt: string, schema: unknown) => { text: string; data?: unknown };
  readonly mode?: 'production' | 'development';
}

export interface RpcLogEntry {
  readonly method: string;
  readonly params: unknown;
  /** The error code, or undefined when the call succeeded. */
  code?: string;
}

export interface MockHost {
  readonly items: {
    /** The owner's view: every item, whatever the extension may see. */
    list(filter?: { managedBy?: 'self' | null; directory?: string }): Item[];
    get(id: string): Item | undefined;
    /** The person deletes it: your extension can no longer see or bring it back. */
    delete(id: string): Promise<void>;
  };
  readonly directories: { list(): { id: string; path: string }[] };
  readonly notifications: { readonly shown: { title: string; body: string; itemId?: string }[] };
  readonly messages: { level: string; text: string }[];
  /** Addresses the extension asked to open in the browser (nothing is really opened). */
  readonly opened: string[];
  readonly logs: { level: string; message: string }[];
  readonly statusBar: { items(): { id: string; text: string; tooltip: string }[] };
  readonly network: {
    readonly requests: { url: string; method: string; headers: Record<string, string> }[];
  };
  readonly rpcLog: RpcLogEntry[];
  readonly audit: { method: string; outcome: 'ok' | 'denied' | 'error'; code?: string }[];
  readonly views: {
    messagesTo(viewId: string): unknown[];
    /** A message from the view to the extension. */
    send(viewId: string, message: unknown): Promise<void>;
    badge(viewId: string): number | null;
  };
  readonly commands: { execute(id: string, ...args: unknown[]): Promise<unknown> };
  readonly scheduler: {
    /** Runs jobs that are due and delivers scheduled notifications. */
    runDue(): Promise<string[]>;
    runJob(id: string): Promise<void>;
  };
  readonly clock: { now(): string; advance(duration: string): Promise<void> };
  readonly settings: { set(key: string, value: unknown): Promise<void> };
  /** The next questions the person is asked get these answers; otherwise they dismiss them. */
  answer(...values: (string | null)[]): void;
  grant(capability: Capability): Promise<void>;
  revoke(capability: Capability): Promise<void>;
  grantDirectory(grant: { directory: string; level: Level; effect?: 'allow' | 'deny' }): void;
  /** The next call of `method` fails with `code`. */
  failNext(method: string, code: RpcErrorCode, message?: string): void;
  /** Waits until no call is in flight and events have been handled. */
  idle(): Promise<void>;
  dispose(): Promise<void>;
}

export interface Mock {
  readonly ctx: ExtensionContext;
  readonly host: MockHost;
}

/** Header names in lower case, whatever the app used to send them. */
const lowerCased = (headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8')) as unknown;

function loadManifest(source: MockOptions['manifest']): Manifest {
  const raw =
    typeof source === 'object'
      ? source
      : source !== undefined
        ? readJson(source)
        : existsSync('manifest.json')
          ? readJson('manifest.json')
          : undefined;
  if (raw === undefined) {
    throw new Error(
      'createMockContext: no manifest.json here. Pass { manifest: <path or object> }.',
    );
  }
  const result = validateManifest(raw);
  if (!result.ok) {
    const lines = result.issues.map((i) => `  ${i.path}: ${i.message}`);
    throw new Error(`createMockContext: the manifest is not valid.\n${lines.join('\n')}`);
  }
  return result.value;
}

export function createMockContext(options: MockOptions = {}): Mock {
  const manifest = loadManifest(options.manifest);
  const id = manifest.id;
  const approved = new Set<Capability>(
    options.capabilities ?? [...manifest.capabilities.required, ...manifest.capabilities.optional],
  );
  const zone = options.zone ?? 'UTC';

  let advanced = 0;
  const start = options.clock === undefined ? Date.now() : Date.parse(options.clock);
  if (Number.isNaN(start))
    throw new Error(`createMockContext: bad clock "${String(options.clock)}".`);
  const nowMs = (): number => start + advanced;
  const now = (): Instant => new Date(nowMs()).toISOString().replace(/\.\d{3}Z$/, 'Z') as Instant;

  const db = openDb(':memory:');
  migrate(db, now);
  const ids = createUuidV7Generator({
    nowMs,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  });
  const userId = String(ids.next()) as UserId;
  const deviceId = crypto.randomUUID() as DeviceId;

  const events = createEvents((e) => {
    logs.push({ level: 'error', message: e instanceof Error ? e.message : String(e) });
  });
  const handlers: Handlers = { commands: new Map(), jobs: new Map(), views: new Map() };
  const logs: MockHost['logs'] = [];
  const messages: MockHost['messages'] = [];
  const opened: string[] = [];
  const shown: MockHost['notifications']['shown'] = [];
  const requests: MockHost['network']['requests'] = [];
  const rpcLog: RpcLogEntry[] = [];
  const audit: MockHost['audit'] = [];
  const posted: { viewId: string; message: unknown }[] = [];
  const answers: (string | null)[] = [];
  const failures: { method: string; code: RpcErrorCode; message: string }[] = [];
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>): void => {
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => undefined);
  };

  const publish = (batch: ChangeBatch): void => {
    if (!batch.entities.some((e) => e.type === 'item')) return;
    if (![...approved].some((c) => c.startsWith('items.read'))) return;
    track(Promise.resolve().then(() => events.items.fire({ cursor: batch.seq })));
  };
  const deps = { db, ids, now, publish };
  const ext = new ExtData(deps, userId, deviceId, DEFAULT_LIMITS);
  const seeder: Seeder = { deps, userId, deviceId };

  const install = (mountDirectoryId: string | null): void => {
    ext.installationUpsert({
      id,
      version: manifest.version,
      dev: options.mode !== 'production',
      source: 'folder',
      sha256: '',
      approved: [...approved],
      manageOwnItems: true,
      approvedOrigins: approved.has('network') ? manifest.network.origins : [],
      manifest,
      mountDirectoryId,
    });
  };
  const mountName = manifest.contributes.mount?.displayName;
  const mount = mountName === undefined ? null : ext.provisionMount(id, mountName, [...approved]);
  install(mount);

  if (options.fixture !== undefined) {
    seedFixture(
      seeder,
      typeof options.fixture === 'string' ? readJson(options.fixture) : options.fixture,
    );
  }
  for (const grant of options.grants ?? []) grantDirectory(seeder, id, grant);
  for (const [key, value] of Object.entries(options.settings ?? {})) {
    const r = prefs.settingUpdate(db, id, key, value);
    if (!r.ok) throw new Error(`createMockContext: setting "${key}": ${r.error.message}`);
  }

  const state = (): ExtState => ({
    status: 'active',
    approved,
    dev: options.mode !== 'production',
    proposals: new Set(manifest.enabledApiProposals),
  });
  const caller = () => ({
    approvedOrigins: approved.has('network') ? manifest.network.origins : [],
    dev: options.mode !== 'production',
  });

  const permissionsChanged = (): Promise<unknown> =>
    events.permissions.fire({ capabilities: [...approved] as never[] });
  const setCapability = async (capability: Capability, on: boolean): Promise<void> => {
    if (on) approved.add(capability);
    else approved.delete(capability);
    if (on && mount !== null && mountName !== undefined) {
      ext.provisionMount(id, mountName, [...approved]);
    }
    install(mount);
    await permissionsChanged();
  };

  // eslint-disable-next-line @typescript-eslint/require-await -- throws must reject, not throw.
  const runCommand = async (command: string, args: unknown[]): Promise<unknown> => {
    if (!manifest.contributes.commands.some((c) => c.id === command)) {
      throw new Error(`"${command}" is not in contributes.commands in the manifest.`);
    }
    const handler = handlers.commands.get(command);
    if (handler === undefined) {
      throw new Error(`No handler for "${command}". Register it inside activate().`);
    }
    return handler(...args);
  };

  const contributions: ContributionRegistry = new ContributionRegistry({
    ids: () => [id],
    manifestOf: () => manifest,
    isRunnable: () => true,
    isDev: () => options.mode !== 'production',
    mountOf: () => mount,
    toWorker: (_id, viewId, message) => {
      track(Promise.resolve(handlers.views.get(viewId)?.(message)));
      return true;
    },
    emit: (e) => {
      if (e.type === 'message') messages.push({ level: e.level, text: e.text });
      else if (e.type === 'post') posted.push({ viewId: e.viewId, message: e.message });
      else if (e.type === 'changed') {
        queueMicrotask(() => {
          for (const prompt of contributions.snapshot().prompts) {
            // A sign-in code is only shown; it closes when the sign-in finishes.
            if (prompt.kind === 'device') continue;
            contributions.answer(prompt.promptId, answers.shift() ?? null);
          }
        });
      }
    },
    runCommand: async (_id, command, args) => {
      await runCommand(command, args);
      return true;
    },
    openExternal: (url) => {
      opened.push(url);
    },
    grant: async (_id, capability) => {
      await setCapability(capability, true);
      return true;
    },
  });

  const mocks = options.network === undefined ? [] : loadMocks(options.network.mocks);
  const network: NetworkBroker = new NetworkBroker({
    tokenFor: (extensionId, connection) => auth.tokenFor(extensionId, connection),
    refresh: (extensionId, connection) => auth.refresh(extensionId, connection),
    resolve: mockResolver,
    transport: mockTransport(
      () => mocks,
      undefined,
      (r) => {
        requests.push({ url: r.url.href, method: r.method, headers: lowerCased(r.headers) });
      },
    ),
    audit: (e) => {
      audit.push({
        method: `${e.method} ${e.origin}`,
        outcome: e.outcome === 'failed' ? 'error' : e.outcome,
      });
    },
    appVersion: '1.0.0',
    timeoutMs: DEFAULT_LIMITS.network.timeoutMs,
    maxResponseBytes: DEFAULT_LIMITS.network.maxResponseBytes,
    maxRedirects: DEFAULT_LIMITS.network.maxRedirects,
    maxConcurrent: DEFAULT_LIMITS.network.maxConcurrent,
  });

  const secrets = new Map<string, string>();
  const admin = (op: string, args: unknown) => {
    const a = args as { key: string; blob?: string };
    if (op === 'secretPut') secrets.set(a.key, a.blob ?? '');
    if (op === 'secretDelete') secrets.delete(a.key);
    return Promise.resolve({ ok: true as const, value: secrets.get(a.key) ?? null });
  };

  const auth: AuthBroker = new AuthBroker({
    provider: (_id, providerId) =>
      manifest.contributes.authProviders.find((p) => p.id === providerId),
    providers: () => manifest.contributes.authProviders,
    // The token endpoints are answered by the network mocks too.
    post: async (extensionId, url, form) => {
      const r = await network.fetch(
        { extensionId, dev: false, approvedOrigins: [new URL(url).origin] },
        {
          url,
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(form).toString(),
        },
      );
      if (!r.ok) return undefined;
      try {
        return JSON.parse(r.value.body) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    },
    openExternal: (url) => {
      logs.push({ level: 'info', message: `Would open ${url}` });
    },
    consent: (extensionId, text, signal) => contributions.consent(extensionId, text, signal),
    showCode: (extensionId, text, signal) => contributions.showCode(extensionId, text, signal),
    load: (_id, providerId) => Promise.resolve(secrets.get(AUTH_KEY_PREFIX + providerId)),
    save: (_id, providerId, value) => {
      secrets.set(AUTH_KEY_PREFIX + providerId, value);
      return Promise.resolve(true);
    },
    remove: (_id, providerId) => {
      secrets.delete(AUTH_KEY_PREFIX + providerId);
      return Promise.resolve();
    },
    now: () => now(),
    // Device sign-in polls without waiting.
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
  });

  const router = new RpcRouter({
    limits: DEFAULT_LIMITS,
    // Real elapsed time as well, so a long test does not run out of rate-limit tokens.
    clock: () => Date.now() + advanced,
    state,
    isData: isDataMethod,
    data: (extensionId, method, params) => Promise.resolve(ext.call(extensionId, method, params)),
    handlers: {
      ...mainHandlers({
        network,
        caller,
        admin,
        auth,
        cipher: {
          available: () => Promise.resolve(true),
          encrypt: (s) => Promise.resolve(Buffer.from(s)),
          decrypt: (b) => Promise.resolve(b.toString()),
        },
        notify: (_id, title, body, itemId) => {
          shown.push({ title, body, ...(itemId === undefined ? {} : { itemId }) });
        },
        log: (_id, level, message) => {
          logs.push({ level, message });
        },
        environment: () => ({
          appVersion: '1.0.0',
          platform: process.platform,
          locale: options.locale ?? 'en-US',
          zone,
          theme: options.theme ?? 'light',
        }),
        ...(options.ai === undefined
          ? {}
          : {
              ai: (_id: string, prompt: string, schema: unknown) =>
                Promise.resolve(options.ai?.(prompt, schema)),
            }),
      }),
      ...contributions.handlers(),
    },
    audit: (e) => {
      audit.push({
        method: e.method,
        outcome: e.outcome,
        ...(e.code === undefined ? {} : { code: e.code }),
      });
    },
    onViolation: (_conn, what) => {
      logs.push({ level: 'error', message: `Protocol violation: ${what}` });
    },
  });

  const conn = { extensionId: id, kind: 'worker' as const, connId: 'mock' };
  const rpc = createRpc((message) => {
    // The same copy a real message channel makes: functions and prototypes do not survive.
    const sent = structuredClone(message) as { id?: number; method?: string; params?: unknown };
    const entry: RpcLogEntry | undefined =
      sent.method === undefined ? undefined : { method: sent.method, params: sent.params };
    if (entry !== undefined) rpcLog.push(entry);
    const planned = failures.findIndex((f) => f.method === sent.method);
    const [failure] = planned < 0 ? [] : failures.splice(planned, 1);
    const reply =
      failure === undefined
        ? router.handle(conn, sent)
        : Promise.resolve(errorResponse(sent.id ?? 0, failure.code, failure.message));
    track(
      reply.then((r) => {
        if (r === undefined) return;
        const code = (r as { error?: { code?: string } }).error?.code;
        if (entry !== undefined && code !== undefined) entry.code = code;
        rpc.receive(structuredClone(r));
      }),
    );
  });

  const api: SynqroyApi = createApi(rpc.call, events, handlers);
  const ctx: ExtensionContext = {
    extension: {
      id,
      version: manifest.version,
      mode: options.mode ?? 'development',
      apiVersion: API_VERSION,
    },
    api,
    subscriptions: [],
    mount: mount === null ? null : { directoryId: mount },
    activationReason: 'test',
  };

  const jobStates = new Map<string, JobState>();
  const scheduler = new ExtScheduler(
    {
      get: (_e, j) => jobStates.get(j),
      put: (_e, j, s) => void jobStates.set(j, s),
      remove: (_e, j) => void jobStates.delete(j),
    },
    { clock: nowMs, online: () => true, onAc: () => true, random: () => 0 },
  );
  const jobs = (): JobSpec[] => {
    const declared: JobSpec[] = [...manifest.contributes.jobs];
    for (const j of prefs.jobsList(db, id) as JobSpec[]) {
      if (!declared.some((d) => d.id === j.id)) declared.push(j);
    }
    return declared;
  };
  const runJob = async (jobId: string): Promise<void> => {
    const handler = handlers.jobs.get(jobId);
    if (handler === undefined) throw new Error(`No handler for job "${jobId}".`);
    await handler({ id: jobId, signal: new AbortController().signal });
  };
  const schedule = (): void => {
    if (approved.has('scheduler.background')) scheduler.sync(id, jobs());
  };
  schedule();

  const idle = async (): Promise<void> => {
    do {
      await Promise.allSettled([...pending]);
      await new Promise((resolve) => setImmediate(resolve));
    } while (pending.size > 0);
  };

  const host: MockHost = {
    items: {
      list: (filter = {}) => {
        const paths = directoryPaths(seeder);
        return db
          .all('SELECT json FROM items WHERE deleted_at IS NULL ORDER BY seq')
          .map((r) => parseItem(r.json))
          .filter(
            (i) =>
              (filter.managedBy === undefined ||
                (filter.managedBy === null
                  ? (i.managedBy ?? null) === null
                  : String(i.managedBy) === id)) &&
              (filter.directory === undefined ||
                String(i.directoryId) === paths.get(filter.directory)),
          );
      },
      get: (itemId) => host.items.list().find((i) => i.id === itemId),
      delete: async (itemId) => {
        const item = host.items.get(itemId);
        if (item === undefined) throw new Error(`There is no item "${itemId}".`);
        trashItem(seeder, item);
        await idle();
      },
    },
    directories: {
      list: () => {
        const live = new Set(listDirectories(db).map((d) => String(d.id)));
        return [...directoryPaths(seeder)]
          .filter(([, dirId]) => live.has(dirId))
          .map(([path, dirId]) => ({ id: dirId, path }));
      },
    },
    notifications: { shown },
    messages,
    opened,
    logs,
    statusBar: {
      items: () =>
        contributions
          .snapshot()
          .statusItems.map((s) => ({ id: s.id, text: s.text, tooltip: s.tooltip })),
    },
    network: { requests },
    rpcLog,
    audit,
    views: {
      messagesTo: (viewId) => posted.filter((p) => p.viewId === viewId).map((p) => p.message),
      send: async (viewId, message) => {
        await handlers.views.get(viewId)?.(structuredClone(message));
        await idle();
      },
      badge: (viewId) => contributions.snapshot().views.find((v) => v.id === viewId)?.badge ?? null,
    },
    commands: {
      execute: async (command, ...args) => {
        const result = await runCommand(command, args);
        await idle();
        return result;
      },
    },
    scheduler: {
      runDue: async () => {
        for (const n of prefs.notificationsTake(db, nowMs())) {
          shown.push({ title: n.title, body: n.body });
        }
        if (!approved.has('scheduler.background')) return [];
        schedule();
        const ran: string[] = [];
        for (const due of scheduler.due(id, jobs())) {
          await runJob(due.job.id);
          scheduler.succeeded(id, due.job);
          ran.push(due.job.id);
        }
        await idle();
        return ran;
      },
      runJob: async (jobId) => {
        await runJob(jobId);
        await idle();
      },
    },
    clock: {
      now,
      advance: async (duration) => {
        const ms = parseDuration(duration);
        if (ms === undefined)
          throw new Error(`Bad duration "${duration}". Use ISO 8601: PT1H, P1D.`);
        schedule();
        advanced += ms;
        await idle();
      },
    },
    settings: {
      set: async (key, value) => {
        const r = prefs.settingUpdate(db, id, key, value);
        if (!r.ok) throw new Error(r.error.message);
        await events.settings.fire({ key, value });
        await idle();
      },
    },
    answer: (...values) => {
      answers.push(...values);
    },
    grant: (capability) => setCapability(capability, true),
    revoke: (capability) => setCapability(capability, false),
    grantDirectory: (grant) => {
      grantDirectory(seeder, id, grant);
    },
    failNext: (method, code, message) => {
      failures.push({
        method,
        code,
        message: message ?? extError(code, 'Injected failure.').message,
      });
    },
    idle,
    dispose: async () => {
      await idle();
      for (const d of ctx.subscriptions.splice(0).reverse()) d.dispose();
      contributions.forget(id);
      router.forget(id);
      db.close();
    },
  };

  return { ctx, host };
}
