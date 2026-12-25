/**
 * The extension runtime both apps run (prompt 05): it connects the rules in `@synqroy/host` to the
 * data service. Everything that differs between a desktop and a browser is in `Platform`; picking a
 * package to install is in each app's subclass.
 */
import { err, ok, type Capability, type Result } from '@synqroy/core';
import type { ApiClient } from '@synqroy/api-client';
import { API_VERSION, methodDef } from '@synqroy/protocol';
import { AuthBroker } from '@synqroy/host/auth';
import { DEFAULT_LIMITS, EXT_COMPAT_VERSION } from '@synqroy/host/config';
import { ContributionRegistry } from '@synqroy/host/contributions';
import { extError } from '@synqroy/host/errors';
import { isDataMethod } from '@synqroy/host/extData';
import { AUTH_KEY_PREFIX, mainHandlers, type SecretCipher } from '@synqroy/host/mainHandlers';
import { NetworkBroker, type Resolver, type Transport } from '@synqroy/host/network';
import { RpcRouter } from '@synqroy/host/router';
import {
  ExtScheduler,
  parseDuration,
  type JobSpec,
  type JobState,
  type JobStore,
} from '@synqroy/host/scheduler';
import type {
  ChangeBatchDto,
  DevEntryDto,
  DevPanelDto,
  DevRequest,
  ExtensionPlacesDto,
  ExtensionSettingsDto,
  ExtensionUiEvent,
  PendingInstallDto,
} from '../ipc/contract.js';
import type { IpcResult } from '../ipc/define.js';
import { ExtensionManager, type Admin } from './manager.js';
import { ExtensionStore } from './store.js';
import { HostSupervisor, type HostLike } from './supervisor.js';

export interface HostRequest {
  readonly id: string;
  /** Package-relative path of the worker bundle (manifest `main`). */
  readonly main: string;
  readonly manager: ExtensionManager;
  readonly dev: boolean;
  readonly pingEveryMs: number;
}

/** What development mode records and can fake. Only the desktop has it. */
export interface DevHooks {
  add(entry: Omit<DevEntryDto, 'seq' | 'at' | 'detail'> & { detail?: unknown }): void;
  resolver(real: Resolver): Resolver;
  transport(real: Transport): Transport;
}

export interface Platform {
  readonly appVersion: string;
  /** Where installed packages are kept. */
  readonly root: string;
  createHost(request: HostRequest): HostLike;
  memoryOf(pid: number): number | undefined;
  notify(title: string, body: string, onClick?: () => void): void;
  openExternal(url: string): void;
  readonly resolve: Resolver;
  readonly transport: Transport;
  readonly cipher: SecretCipher;
  environment(): { platform: string; locale: string; theme: 'dark' | 'light' };
  online(): boolean;
  onAc(): boolean;
  /** Calls these when the computer sleeps or the page is put aside, and when it is back. */
  onSleep(sleep: () => void, wake: () => void): void;
  log(line: string): void;
}

export interface RuntimeDeps {
  readonly platform: Platform;
  readonly call: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly safeMode: boolean;
  readonly dev?: DevHooks | undefined;
  readonly openItem: (id: string) => void;
  readonly emit: (event: ExtensionUiEvent) => void;
  /** The signed-in server, for AI and for sharing background jobs between devices. */
  readonly server?: (() => ApiClient | undefined) | undefined;
}

interface Failure {
  code: string;
  message: string;
}

const TICK_MS = 5000;

export abstract class ExtensionRuntime {
  readonly manager: ExtensionManager;
  readonly contributions: ContributionRegistry;
  readonly store: ExtensionStore;
  protected readonly admin: Admin;
  private ticking = false;
  /** `extensionId/viewId` of every view the renderer has mounted. */
  private readonly openViews = new Set<string>();
  private readonly supervisor: HostSupervisor;
  private readonly router: RpcRouter;
  private readonly scheduler: ExtScheduler;
  private readonly jobs = new Map<string, JobState>();
  private readonly crashes = new Map<string, number[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** What is installed here has been told to the account since signing in. */
  private reported = false;
  private readonly upgrading = new Map<string, number>();
  private readonly notify: (id: string, title: string, body: string, itemId?: string) => void;

  constructor(protected readonly deps: RuntimeDeps) {
    const { platform, dev } = deps;
    const limits = DEFAULT_LIMITS;
    const clock = (): number => Date.now();
    const admin: Admin = async (op, args) => {
      const r = await deps.call('xhost.admin', { op, args });
      return r.ok ? ok(r.value) : err({ message: r.error.message, code: r.error.code });
    };
    this.admin = admin;
    // Successful reads, heartbeats and log lines are not recorded: they would bury what matters and
    // double the traffic to the data service.
    const record = (
      id: string,
      method: string,
      outcome: 'ok' | 'denied' | 'error',
      code?: string,
    ) => {
      const quiet = method.startsWith('lifecycle.') || method.startsWith('log.');
      if (outcome === 'ok' && (quiet || methodDef(method)?.rate === 'read')) return;
      void admin('auditAdd', { id, method, outcome, ...(code === undefined ? {} : { code }) });
    };
    const log = (id: string, level: string, message: string): void => {
      dev?.add({
        kind: 'log',
        extensionId: id,
        method: level,
        outcome: level === 'error' ? 'error' : 'ok',
        detail: message,
      });
      platform.log(`[ext ${id}] ${level}: ${message.slice(0, 500)}`);
    };

    this.supervisor = new HostSupervisor({
      limits,
      clock,
      createHost: (id) =>
        platform.createHost({
          id,
          main: this.manager.manifestOf(id)?.main ?? '',
          manager: this.manager,
          dev: this.manager.caller(id)?.dev === true,
          pingEveryMs: limits.heartbeatEveryMs,
        }),
      isRunnable: (id) => !deps.safeMode && this.manager.isRunnable(id),
      recordCrash: (id, at) => {
        const times = [...(this.crashes.get(id) ?? []), at].filter(
          (t) => at - t < limits.quarantineWindowMs,
        );
        this.crashes.set(id, times);
        void admin('recordCrash', { id, at, windowMs: limits.quarantineWindowMs });
        if ((this.upgrading.get(id) ?? 0) > at) void this.undoUpdate(id);
        return times;
      },
      quarantine: (id, reason) => {
        log(id, 'error', `Quarantined: ${reason}`);
        this.crashes.delete(id);
        void this.manager.quarantine(id);
        this.notify(
          id,
          this.manager.manifestOf(id)?.displayName ?? id,
          'Turned off after crashing repeatedly. You can turn it on again in Extensions.',
        );
      },
      memoryOf: (pid) => platform.memoryOf(pid),
      log,
      holdsOpen: (id) => [...this.openViews].some((k) => k.startsWith(`${id}/`)),
    });

    this.manager = new ExtensionManager({
      root: platform.root,
      appVersion: EXT_COMPAT_VERSION,
      admin,
      supervisor: this.supervisor,
      forgetRouter: (id) => {
        this.router.forget(id);
        this.contributions.forget(id);
      },
      clock,
      onChanged: () => {
        deps.emit({ type: 'changed' });
      },
      inFlight: (id) => this.router.inFlightCount(id),
    });

    this.store = new ExtensionStore({
      manager: this.manager,
      root: platform.root,
      server: () => deps.server?.(),
      clock,
      updated: (id) => {
        this.installed(id, true);
      },
      tell: (id, body) => {
        platform.notify(this.manager.manifestOf(id)?.displayName ?? id, body);
      },
      changed: () => {
        deps.emit({ type: 'changed' });
      },
    });

    this.contributions = new ContributionRegistry({
      ids: () => this.manager.ids(),
      manifestOf: (id) => this.manager.manifestOf(id),
      isRunnable: (id) => !deps.safeMode && this.manager.isRunnable(id),
      emit: deps.emit,
      isDev: (id) => this.manager.caller(id)?.dev === true,
      mountOf: (id) => this.manager.mountOf(id),
      toWorker: (id, viewId, message) =>
        this.supervisor.send(id, 'view.message', { viewId, message }),
      runCommand: (id, command, args) => this.runCommand(id, command, args),
      openExternal: (url) => {
        platform.openExternal(url);
      },
      grant: (id, capability) => this.manager.grantOptional(id, capability),
    });
    this.notify = (id, title, body, itemId): void => {
      const name = this.manager.manifestOf(id)?.displayName ?? id;
      // The extension's name is always shown: it cannot pose as Synqroy or another app.
      platform.notify(
        `${name}: ${title}`,
        body,
        itemId === undefined
          ? undefined
          : () => {
              deps.openItem(itemId);
            },
      );
    };

    const resolve: Resolver = (host) => platform.resolve(host);
    const network: NetworkBroker = new NetworkBroker({
      shared: async (id, url) => {
        // Development installs always reach the real website (or its mock).
        if (this.manager.caller(id)?.dev !== false) return undefined;
        const declared = this.manager
          .manifestOf(id)
          ?.sharedData?.find((s) => new URL(s.url).href === url);
        if (declared === undefined) return undefined;
        const answer = await deps.server?.()?.marketShared(id, declared.url);
        if (answer === undefined) return undefined;
        const body = Buffer.from(answer.body, 'base64');
        return { status: answer.status, headers: answer.headers, body };
      },
      resolve: dev === undefined ? resolve : dev.resolver(resolve),
      transport: dev === undefined ? platform.transport : dev.transport(platform.transport),
      // Where data goes, per origin (no paths or bodies), for the user to read.
      audit: (e, id) => {
        const outcome = e.outcome === 'failed' ? 'error' : e.outcome;
        record(id, `${e.method} ${e.origin}`, outcome);
        dev?.add({ kind: 'network', extensionId: id, method: `${e.method} ${e.origin}`, outcome });
      },
      appVersion: platform.appVersion,
      timeoutMs: limits.network.timeoutMs,
      maxResponseBytes: limits.network.maxResponseBytes,
      maxRedirects: limits.network.maxRedirects,
      maxConcurrent: limits.network.maxConcurrent,
      tokenFor: (id, connection) => auth.tokenFor(id, connection),
      refresh: (id, connection) => auth.refresh(id, connection),
    });
    const { cipher } = platform;
    const auth: AuthBroker = new AuthBroker({
      provider: (id, providerId) =>
        this.manager.manifestOf(id)?.contributes.authProviders.find((p) => p.id === providerId),
      providers: (id) => this.manager.manifestOf(id)?.contributes.authProviders ?? [],
      post: async (id, url, form) => {
        const caller = this.manager.caller(id);
        if (caller === undefined) return undefined;
        // The same guard as any request, limited to the endpoint's own origin.
        const r = await network.fetch(
          { extensionId: id, dev: caller.dev, approvedOrigins: [new URL(url).origin] },
          {
            url,
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
            },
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
        platform.openExternal(url);
      },
      consent: (id, text, signal) => this.contributions.consent(id, text, signal),
      showCode: (id, text, signal) => this.contributions.showCode(id, text, signal),
      load: async (id, providerId) => {
        const r = await admin('secretGet', { id, key: AUTH_KEY_PREFIX + providerId });
        if (!r.ok || typeof r.value !== 'string') return undefined;
        return cipher.decrypt(Buffer.from(r.value, 'base64')).catch(() => undefined);
      },
      save: async (id, providerId, value) => {
        if (!(await cipher.available())) return false;
        const r = await admin('secretPut', {
          id,
          key: AUTH_KEY_PREFIX + providerId,
          blob: (await cipher.encrypt(value)).toString('base64'),
        });
        return r.ok;
      },
      remove: async (id, providerId) => {
        await admin('secretDelete', { id, key: AUTH_KEY_PREFIX + providerId });
      },
      now: () => new Date().toISOString(),
      sleep: (ms, signal) =>
        new Promise((done) => {
          const finish = (): void => {
            clearTimeout(t);
            signal.removeEventListener('abort', finish);
            done();
          };
          const t = setTimeout(finish, ms);
          signal.addEventListener('abort', finish);
        }),
    });

    const violations = new Map<string, number>();
    this.router = new RpcRouter({
      limits,
      clock,
      state: (id) => this.manager.state(id),
      isData: isDataMethod,
      data: async (extensionId, method, params) => {
        const r = await deps.call('xhost.call', { extensionId, method, params });
        if (r.ok) return ok(r.value);
        return err(extError(r.error.code as never, r.error.message));
      },
      handlers: {
        ...mainHandlers({
          network,
          caller: (id) => this.manager.caller(id),
          admin,
          cipher,
          auth,
          ai: async (extensionId, prompt, schema) =>
            deps.server?.()?.aiComplete({
              extensionId,
              prompt,
              ...(schema === undefined ? {} : { schema }),
            }),
          notify: this.notify,
          log,
          environment: () => ({
            appVersion: platform.appVersion,
            ...platform.environment(),
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
        }),
        ...this.contributions.handlers(),
        ...this.supervisor.handlers(),
        'lifecycle.failed': (p, { conn }) => {
          const id = conn.extensionId;
          log(id, 'error', `Failed to start: ${(p as { message: string }).message}`);
          if ((this.upgrading.get(id) ?? 0) > Date.now()) void this.undoUpdate(id);
          return ok(null);
        },
      },
      audit: (e) => {
        record(e.extensionId, e.method, e.outcome, e.code);
      },
      trace: (e) => {
        if (e.method.startsWith('lifecycle.') || e.method.startsWith('log.')) return;
        dev?.add({
          kind: 'call',
          extensionId: e.extensionId,
          method: e.method,
          outcome: e.outcome,
          ...(e.code === undefined ? {} : { code: e.code }),
          // Secrets never reach the log, even in development.
          detail: e.method.startsWith('secrets.') ? '(hidden)' : e.params,
        });
      },
      onViolation: (conn, what) => {
        const n = (violations.get(conn.extensionId) ?? 0) + 1;
        violations.set(conn.extensionId, n);
        log(conn.extensionId, 'warn', `Protocol violation: ${what}`);
        if (n >= limits.violationsToQuarantine) {
          violations.delete(conn.extensionId);
          void this.manager.quarantine(conn.extensionId);
        }
      },
    });
    this.supervisor.attach(this.router);

    const key = (e: string, j: string): string => `${e}/${j}`;
    const store: JobStore = {
      get: (e, j) => this.jobs.get(key(e, j)),
      put: (e, j, s) => {
        this.jobs.set(key(e, j), s);
        void admin('jobPut', { id: e, jobId: j, ...s });
      },
      remove: (e, j) => {
        this.jobs.delete(key(e, j));
        void admin('jobRemove', { id: e, jobId: j });
      },
    };
    this.scheduler = new ExtScheduler(store, {
      clock,
      online: () => platform.online(),
      onAc: () => platform.onAc(),
      random: () => Math.random(),
    });
  }

  /** Asks the user for a package; `null` when they changed their mind. */
  abstract pickPackage(
    kind: 'zip' | 'folder' | 'startup',
  ): Promise<Result<PendingInstallDto | null, Failure>>;

  /** The development panel; `null` in a normal window. */
  devControl(_request: DevRequest): Promise<DevPanelDto | null> {
    return Promise.resolve(null);
  }

  /** Whether this extension is being installed from a development folder right now. */
  protected reloading(_id: string): boolean {
    return false;
  }

  async start(): Promise<void> {
    this.deps.platform.onSleep(
      () => {
        this.broadcast('lifecycle.suspend');
        this.supervisor.suspend();
      },
      () => {
        this.supervisor.resume();
        this.broadcast('lifecycle.resume');
      },
    );
    await this.manager.refresh();
    await this.manager.disableIncompatible();
    const saved = await this.admin('jobsList', {});
    if (saved.ok) {
      for (const j of saved.value as ({ id: string; jobId: string } & JobState)[]) {
        this.jobs.set(`${j.id}/${j.jobId}`, j);
      }
    }
    if (this.deps.safeMode) return;
    for (const id of this.manager.ids()) {
      // A development folder is about to be installed again; do not start the old copy first.
      if (this.reloading(id)) continue;
      if (this.manager.manifestOf(id)?.activationEvents.includes('onStartupFinished') === true) {
        void this.activate(id, 'onStartupFinished');
      }
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
  }

  /** Starts the host if needed and tells a freshly started worker why. */
  protected async activate(id: string, reason: string, command?: string): Promise<boolean> {
    const r = await this.supervisor.activate(id);
    if (!r.ok) return false;
    if (this.supervisor.claimActivation(id)) {
      const info = this.manager.info(id);
      const mount = info?.mountDirectoryId ?? null;
      this.supervisor.send(id, 'activate', {
        reason,
        extension: {
          id,
          version: info?.version ?? '0.0.0',
          mode: info?.dev === true ? 'development' : 'production',
          apiVersion: API_VERSION,
        },
        mount: mount === null ? null : { directoryId: mount },
        ...(command === undefined ? {} : { command }),
      });
    }
    return true;
  }

  /**
   * Tells the account what is installed here and how it was approved, so a browser or another
   * computer can find it. Development folders stay on this computer.
   */
  async reportInstalls(only?: string): Promise<void> {
    const api = this.deps.server?.();
    if (api === undefined) return;
    for (const e of this.manager.list()) {
      if (e.dev || (only !== undefined && e.id !== only)) continue;
      await api
        .saveInstallation(e.id, {
          version: e.version,
          name: e.name,
          enabled: e.status === 'active',
          capabilities: e.approved,
          origins: e.approvedOrigins,
          manageOwnItems: e.manageOwnItems,
        })
        .catch(() => undefined);
    }
  }

  /** Takes an extension off the account's list of what is installed. */
  async forgetInstall(id: string): Promise<void> {
    await this.deps
      .server?.()
      ?.removeInstallation(id)
      .catch(() => undefined);
  }

  /**
   * Installs, one at a time, what the account has installed elsewhere and is published in the
   * marketplace. Only what was already approved is approved again: an extension that now asks for
   * more, or is not in the marketplace, is left for the person to install themselves.
   */
  async restoreFromAccount(): Promise<string[]> {
    const api = this.deps.server?.();
    if (api === undefined || this.deps.safeMode) return [];
    const { installations } = await api.installations();
    const restored: string[] = [];
    for (const record of installations) {
      if (this.manager.ids().includes(record.id)) continue;
      const before = record.data as {
        enabled?: boolean;
        capabilities?: string[];
        origins?: string[];
        manageOwnItems?: boolean;
      };
      const approved = new Set(before.capabilities ?? []);
      const staged = await this.store.stage(record.id).catch(() => undefined);
      if (!staged?.ok) continue;
      const pending = staged.value;
      if (!pending.required.every((c) => approved.has(c))) {
        this.manager.cancel(pending.token);
        continue;
      }
      const installed = await this.manager.install(pending.token, {
        capabilities: [...pending.required, ...pending.optional].filter((c) =>
          approved.has(c),
        ) as Capability[],
        origins: (before.origins ?? pending.origins).filter((o) => pending.origins.includes(o)),
        manageOwnItems: before.manageOwnItems ?? true,
      });
      if (!installed.ok) continue;
      this.store.installed(pending.token, record.id);
      this.installed(record.id, false);
      if (before.enabled === false) await this.manager.setEnabled(record.id, false);
      restored.push(record.id);
      this.deps.emit({ type: 'changed' });
    }
    return restored;
  }

  /** After an install or update, if the extension asked to hear about it. */
  installed(id: string, upgraded: boolean): void {
    const reason = upgraded ? 'onUpgrade' : 'onInstall';
    if (this.manager.manifestOf(id)?.activationEvents.includes(reason) === true) {
      // A crash while the new version migrates its data puts the previous version back.
      if (upgraded) this.upgrading.set(id, Date.now() + 60_000);
      void this.activate(id, reason);
    }
  }

  private async undoUpdate(id: string): Promise<void> {
    this.upgrading.delete(id);
    const name = this.manager.manifestOf(id)?.displayName ?? id;
    const back = await this.manager.rollback(id);
    if (!back.ok) return;
    this.crashes.delete(id);
    this.notify(id, name, `The update failed to start, so version ${back.value.version} is back.`);
  }

  private async tick(): Promise<void> {
    this.supervisor.tick();
    const signedIn = this.deps.server?.() !== undefined;
    if (signedIn && !this.reported) {
      this.reported = true;
      void this.reportInstalls();
    } else if (!signedIn) this.reported = false;
    if (!this.deps.safeMode) this.store.maybeCheck();
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = await this.admin('notificationsTake', { now: Date.now() });
      if (due.ok) {
        for (const n of due.value as { id: string; title: string; body: string }[]) {
          this.notify(n.id, n.title, n.body);
        }
      }
      for (const id of this.manager.ids()) {
        if (!this.manager.isRunnable(id)) continue;
        if (this.manager.state(id)?.approved.has('scheduler.background') !== true) continue;
        const jobs = await this.jobsOf(id);
        this.scheduler.sync(id, jobs);
        for (const d of this.scheduler.due(id, jobs)) void this.runShared(id, d.job);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Jobs from the manifest plus those the extension registered at run time. */
  private async jobsOf(id: string): Promise<JobSpec[]> {
    const declared: JobSpec[] = [...(this.manager.manifestOf(id)?.contributes.jobs ?? [])];
    const dynamic = await this.admin('dynamicJobs', { id });
    if (dynamic.ok) {
      for (const j of dynamic.value as JobSpec[]) {
        if (!declared.some((d) => d.id === j.id)) declared.push(j);
      }
    }
    return declared;
  }

  /** Skips a job another of the user's devices has taken. Offline or signed out, it just runs. */
  private async runShared(id: string, job: JobSpec): Promise<void> {
    const server = this.deps.server?.();
    if (server !== undefined) {
      const seconds = Math.max(1, Math.round((parseDuration(job.every) ?? 0) / 1000));
      const lease = await server.lease(id, job.id, seconds).catch(() => ({ granted: true }));
      if (!lease.granted) return;
    }
    await this.runJob(id, job);
  }

  protected async runJob(id: string, job: JobSpec): Promise<void> {
    if ((await this.activate(id, 'onJob')) && this.supervisor.send(id, 'job.run', { id: job.id })) {
      this.scheduler.succeeded(id, job);
    } else this.scheduler.failed(id, job);
  }

  async settings(id: string): Promise<Result<ExtensionSettingsDto, Failure>> {
    const manifest = this.manager.manifestOf(id);
    if (manifest === undefined) {
      return err({ code: 'NOT_FOUND', message: 'That extension is not installed.' });
    }
    const values = await this.admin('settings', { id });
    if (!values.ok) return err({ code: 'NOT_FOUND', message: values.error.message });
    return ok({
      properties: manifest.contributes.settings?.properties ?? {},
      values: values.value as Record<string, unknown>,
    });
  }

  /** Every installed extension that lists places, with where each goes now. */
  async places(): Promise<Result<ExtensionPlacesDto[], Failure>> {
    const out: ExtensionPlacesDto[] = [];
    for (const info of this.manager.list()) {
      const manifest = this.manager.manifestOf(info.id);
      if ((manifest?.contributes.places ?? []).length === 0) continue;
      const r = await this.admin('placeStates', { id: info.id });
      if (!r.ok) continue;
      out.push({
        id: info.id,
        name: manifest?.displayName ?? info.id,
        places: r.value as ExtensionPlacesDto['places'],
      });
    }
    return ok(out);
  }

  /** Sends a place somewhere else, moving what is there along when asked. */
  async setPlace(
    id: string,
    place: string,
    dirId: string | null,
    move: boolean,
    onlyOwn: boolean,
  ): Promise<Result<{ moved: number }, Failure>> {
    const r = await this.admin('setPlace', { id, place, dirId, move, onlyOwn });
    if (!r.ok) return err({ code: 'VALIDATION_FAILED', message: r.error.message });
    return ok(r.value as { moved: number });
  }

  /** A value the user chose; the data service validates it against the manifest. */
  async setSetting(id: string, key: string, value: unknown): Promise<Result<null, Failure>> {
    const r = await this.admin('settingUpdate', { id, key, value });
    if (!r.ok) return err({ code: 'VALIDATION_FAILED', message: r.error.message });
    const wakes = this.manager.manifestOf(id)?.activationEvents.includes('onSettingChanged');
    if (this.supervisor.isActive(id) || wakes === true) {
      if (await this.activate(id, 'onSettingChanged')) {
        this.supervisor.send(id, 'settings.changed', { key, value });
      }
    }
    return ok(null);
  }

  async runCommand(id: string, command: string, args: unknown[] = []): Promise<boolean> {
    const known = this.manager.manifestOf(id)?.contributes.commands.some((c) => c.id === command);
    if (known !== true) return false;
    const up = await this.activate(id, 'onCommand', command);
    return up && this.supervisor.send(id, 'command.run', { id: command, args });
  }

  private hasView(id: string, viewId: string): boolean {
    return (
      !this.deps.safeMode &&
      this.manager.isRunnable(id) &&
      this.manager.manifestOf(id)?.contributes.views.some((v) => v.id === viewId) === true
    );
  }

  /**
   * A view\'s icon as a `data:` address. Only a small, plain svg is passed on: no scripts, no
   * outside references; it is drawn as a mask, never run as a page.
   */
  async viewIcon(id: string, path: string): Promise<string | null> {
    const manifest = this.manager.manifestOf(id);
    if (manifest?.contributes.views.some((v) => v.icon === path) !== true) {
      return null;
    }
    const file = await this.manager.readPackageFile(id, path);
    if (file === undefined || file.byteLength > 8 * 1024) return null;
    const text = file.toString('utf8');
    if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(text)) return null;
    if (/<script|<foreignObject|<image|\son\w+\s*=|href\s*=|url\(\s*['"]?(?!#)/i.test(text)) {
      return null;
    }
    return `data:image/svg+xml;base64,${file.toString('base64')}`;
  }

  /** An extension's name, and its logo for an `<img>`: a small png or a plain svg, or nothing. */
  async icon(id: string): Promise<{ name: string | null; dataUrl: string | null }> {
    const name = this.manager.manifestOf(id)?.displayName ?? null;
    return { name, dataUrl: await this.logo(id) };
  }

  private async logo(id: string): Promise<string | null> {
    const path = this.manager.manifestOf(id)?.icon;
    if (path === undefined) return null;
    const file = await this.manager.readPackageFile(id, path);
    if (file === undefined || file.byteLength > 256 * 1024) return null;
    if (file.subarray(0, 4).toString('latin1') === '\x89PNG') {
      return `data:image/png;base64,${file.toString('base64')}`;
    }
    const text = file.toString('utf8');
    if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(text)) return null;
    if (/<script|<foreignObject|<image|\son\w+\s*=|href\s*=|url\(\s*['"]?(?!#)/i.test(text)) {
      return null;
    }
    return `data:image/svg+xml;base64,${file.toString('base64')}`;
  }

  openView(id: string, viewId: string): boolean {
    if (!this.hasView(id, viewId)) return false;
    this.openViews.add(`${id}/${viewId}`);
    void this.activate(id, 'onView');
    return true;
  }

  closeView(id: string, viewId: string): void {
    this.openViews.delete(`${id}/${viewId}`);
  }

  /** A request from a view: same checks as the worker's, plus the view-only method subset. */
  async viewRequest(
    id: string,
    viewId: string,
    message: unknown,
  ): Promise<Result<{ reply: unknown }, Failure>> {
    if (!this.openViews.has(`${id}/${viewId}`) || !this.hasView(id, viewId)) {
      return err({ code: 'VALIDATION_FAILED', message: 'That view is not open.' });
    }
    if (JSON.stringify(message ?? null).length > DEFAULT_LIMITS.maxMessageBytes) {
      return err({ code: 'VALIDATION_FAILED', message: 'The message is too large.' });
    }
    // A page can speak before its extension is running (just opened, restarted or idled out), and
    // a message for a worker that is not there is lost.
    if ((message as { method?: unknown } | null)?.method === 'views.postMessage') {
      await this.activate(id, 'onView');
    }
    const conn = { extensionId: id, kind: 'view' as const, viewId, connId: `v:${viewId}` };
    return ok({ reply: (await this.router.handle(conn, message)) ?? null });
  }

  /** A hint only: the extension reads what it may see through `items.changesSince`. */
  onChange(batch: ChangeBatchDto): void {
    if (batch.entities.some((e) => e.type === 'grant')) this.permissionsChanged(batch.seq);
    // What an extension saved for the person arrived from the account: only that extension hears.
    const saved = new Set(
      batch.entities.filter((e) => e.type === 'extData').map((e) => e.id.split('|')[0]),
    );
    const running = new Set(this.supervisor.activeIds());
    for (const id of saved) {
      if (id === undefined) continue;
      if (running.has(id)) {
        this.supervisor.send(id, 'storage.changed', { scope: 'synced' });
      } else if (
        this.manager.ids().includes(id) &&
        this.manager.manifestOf(id)?.activationEvents.includes('onStartupFinished') === true
      ) {
        // Not running (a new sign-in, a new computer): start it, it rebuilds what it provides
        // from what was just saved.
        void this.activate(id, 'onStartupFinished');
      }
    }
    if (!batch.entities.some((e) => e.type === 'item')) return;
    for (const id of this.supervisor.activeIds()) {
      const approved = this.manager.state(id)?.approved;
      if (approved === undefined || ![...approved].some((c) => c.startsWith('items.read')))
        continue;
      this.supervisor.send(id, 'items.changed', { cursor: batch.seq, items: [], removed: [] });
    }
  }

  private broadcast(event: 'lifecycle.suspend' | 'lifecycle.resume'): void {
    for (const id of this.supervisor.activeIds()) this.supervisor.send(id, event, {});
  }

  /** Tells running extensions to ask again what they may do. */
  permissionsChanged(aclVersion = 0): void {
    for (const id of this.supervisor.activeIds()) {
      const capabilities = [...(this.manager.state(id)?.approved ?? [])];
      this.supervisor.send(id, 'permissions.changed', { capabilities, aclVersion });
    }
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.supervisor.shutdown();
  }
}
