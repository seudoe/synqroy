/**
 * The signed-in account (prompt 08 §3, §9). Main holds the tokens and does all the network; the
 * data process holds the outbox and applies what comes back. Nothing here needs Electron, so the
 * whole flow runs in tests.
 */
import { ApiError, createApiClient, type ApiClient, type Tokens } from '@synqroy/api-client';
import { syncOnce, type LocalStore, type PullPage, type PushResult } from '@synqroy/sync';
import type {
  AccountDevices,
  AccountState,
  DeviceOp,
  OtherExtension,
  SyncProblems,
} from '../ipc/account.js';
import type { Session, SessionStore, SignInAttempt } from './stores.js';
import type { IpcResult } from '../ipc/define.js';

/** Desktop only: the accounts kept on this computer (see apps/desktop `accountMode.ts`). */
export interface DeviceHooks {
  readonly mode: () => 'none' | 'local' | 'remote';
  readonly localExists: () => boolean;
  /** Writes the operation down and restarts the app; it happens before anything is opened. */
  readonly request: (op: DeviceOp) => void;
}

export interface AccountDeps {
  readonly device?: DeviceHooks | undefined;
  readonly call: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly session: SessionStore;
  /** Sends the person to the sign-in page. The result stops waiting for them. */
  readonly authorize: (attempt: SignInAttempt) => Promise<{ close: () => void }>;
  readonly deviceName: string;
  readonly platform: string;
  readonly defaultServer: string;
  readonly onState: (state: AccountState) => void;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
}

interface DataStatus {
  readonly userId: string | null;
  readonly pending: number;
  readonly conflicts: number;
  readonly problems: number;
  readonly hasData: boolean;
}

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

/** https anywhere; plain http only for a server on this machine. */
export function serverAddress(input: string): string | undefined {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return undefined;
  }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return undefined;
  return url.origin;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
const random = (length: number): string =>
  base64url(crypto.getRandomValues(new Uint8Array(length)));

export class AccountController {
  private saved: Session | undefined;
  private access: { token: string; until: number } | undefined;
  private refreshing: Promise<string | undefined> | undefined;
  private phase: AccountState['phase'] = 'signedOut';
  private error: string | null = null;
  private lastSyncAt: number | null = null;
  private data: DataStatus = {
    userId: null,
    pending: 0,
    conflicts: 0,
    problems: 0,
    hasData: false,
  };
  private running: Promise<void> | undefined;
  private again = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private listening: AbortController | undefined;
  private waiting: { close: () => void } | undefined;
  private server: string;
  private remoteEmpty: boolean | null = null;

  constructor(private readonly deps: AccountDeps) {
    this.server = deps.defaultServer;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  state(): AccountState {
    return {
      phase: this.phase,
      server: this.saved?.server ?? this.server,
      email: this.saved?.email ?? null,
      lastSyncAt: this.lastSyncAt,
      syncing: this.running !== undefined,
      error: this.error,
      pending: this.data.pending,
      conflicts: this.data.conflicts,
      problems: this.data.problems,
      device:
        this.deps.device === undefined
          ? undefined
          : {
              mode: this.deps.device.mode(),
              localExists: this.deps.device.localExists(),
              remoteEmpty: this.remoteEmpty,
            },
    };
  }

  private changed(): void {
    this.deps.onState(this.state());
  }

  private async op<T>(op: string, args: unknown = {}): Promise<T> {
    const r = await this.deps.call('xhost.sync', { op, args });
    if (!r.ok) throw new Error(r.error.message);
    return r.value as T;
  }

  private async refreshStatus(): Promise<void> {
    this.data = await this.op<DataStatus>('status');
  }

  // ---- session ------------------------------------------------------------------------------------

  async start(): Promise<void> {
    await this.refreshStatus();
    this.saved = await this.deps.session.load().catch(() => undefined);
    if (this.saved !== undefined) {
      this.server = this.saved.server;
      this.phase = this.data.userId === this.saved.userId ? 'signedIn' : 'choose';
      if (this.phase === 'signedIn') this.follow();
    }
    this.changed();
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.listening?.abort();
    this.listening = undefined;
    this.waiting?.close();
  }

  private async save(saved: Session): Promise<void> {
    this.saved = saved;
    await this.deps.session.save(saved);
  }

  private async forget(): Promise<void> {
    this.stop();
    this.saved = undefined;
    this.access = undefined;
    this.phase = 'signedOut';
    await this.deps.session.clear();
  }

  private client(server: string = this.saved?.server ?? this.server): ApiClient {
    return createApiClient({
      baseUrl: server,
      token: () => this.token(),
      // A push of many changes can take a while on a server that was asleep.
      timeoutMs: 120_000,
      ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
    });
  }

  private keepAccess(tokens: Tokens): void {
    // A minute early, so a token never expires while a request is on its way.
    this.access = {
      token: tokens.accessToken,
      until: this.now() + (tokens.expiresIn - 60) * 1000,
    };
  }

  /** The current access token. Only one refresh runs at a time: a refresh token works once. */
  async token(): Promise<string | undefined> {
    if (this.access !== undefined && this.access.until > this.now()) return this.access.token;
    this.refreshing ??= this.renew().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async renew(): Promise<string | undefined> {
    const saved = this.saved;
    if (saved === undefined) return undefined;
    try {
      const tokens = await this.client().refresh(saved.refreshToken);
      this.keepAccess(tokens);
      await this.save({ ...saved, refreshToken: tokens.refreshToken });
      return tokens.accessToken;
    } catch (e) {
      await this.ended(e);
      throw e;
    }
  }

  /** The server may end a session in answer to any request: act on it wherever it arrives. */
  private async ended(e: unknown): Promise<void> {
    if (!(e instanceof ApiError) || e.status !== 401 || this.saved === undefined) return;
    await this.forget();
    if (e.code === 'DEVICE_WIPE') {
      await this.op('wipe');
      await this.refreshStatus();
      this.error = 'This device was removed and its account data erased.';
    } else {
      // The data stays; signing in to the same account carries on where it stopped.
      this.error = 'You were signed out. Sign in again to keep syncing.';
    }
    this.changed();
  }

  // ---- signing in ---------------------------------------------------------------------------------

  private async reachable(server: string): Promise<boolean> {
    try {
      const send = this.deps.fetch ?? fetch;
      return (await send(`${server}/v1/health`, { signal: AbortSignal.timeout(5000) })).ok;
    } catch {
      return false;
    }
  }

  async signIn(input: string): Promise<void> {
    const server = serverAddress(input);
    if (server === undefined) throw new Error('Enter an https address, or http://127.0.0.1:port.');
    // A browser tab that cannot load explains nothing, so check before opening one.
    if (!(await this.reachable(server))) {
      throw new Error(
        `No Synqroy server answers at ${server}. For a server on this computer run: pnpm start:local`,
      );
    }
    this.waiting?.close();
    this.server = server;
    this.error = null;
    const codeVerifier = random(32);
    const challenge = base64url(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))),
    );
    const state = random(16);

    const timeout = setTimeout(() => {
      this.cancelSignIn();
    }, SIGN_IN_TIMEOUT_MS);
    const waiting = {
      stop: (): void => undefined,
      close: (): void => {
        clearTimeout(timeout);
        waiting.stop();
        this.waiting = undefined;
      },
    };
    this.waiting = waiting;
    this.phase = 'signingIn';
    this.changed();
    const started = await this.deps.authorize({
      server,
      state,
      codeVerifier,
      url: (redirectUri) =>
        this.client(server).authorizeUrl({
          challenge,
          state,
          redirectUri,
          deviceName: this.deps.deviceName,
          platform: this.deps.platform,
        }),
      complete: async (code, redirectUri) => {
        try {
          await this.finishSignIn(server, { code, codeVerifier, redirectUri });
          clearTimeout(timeout);
          this.waiting = undefined;
        } catch (e) {
          // After the caller has answered the browser: cancelling closes its connection.
          const message = e instanceof Error ? e.message : String(e);
          setTimeout(() => {
            this.cancelSignIn(message);
          }, 0);
          throw e;
        }
      },
    });
    if (this.waiting === waiting) waiting.stop = started.close;
    // Cancelled while the page was opening.
    else if (this.state().phase === 'signedOut') started.close();
  }

  cancelSignIn(error: string | null = null): void {
    this.waiting?.close();
    if (this.phase !== 'signingIn') return;
    this.phase = 'signedOut';
    this.error = error;
    this.changed();
  }

  /** The browser came back: swap the one-time code for tokens. */
  async finishSignIn(
    server: string,
    body: { code: string; codeVerifier: string; redirectUri: string },
  ): Promise<void> {
    this.server = server;
    if (!(await this.deps.session.available())) {
      throw new Error('This computer has no secure storage, so Synqroy cannot stay signed in.');
    }
    const tokens = await this.client(server).exchange(body);
    this.keepAccess(tokens);
    await this.save({
      server,
      userId: tokens.userId,
      email: tokens.email,
      refreshToken: tokens.refreshToken,
    });
    await this.refreshStatus();
    if (this.data.userId === tokens.userId) await this.joined();
    else if (!this.data.hasData) await this.choose('merge');
    else {
      this.remoteEmpty = await this.remoteIsEmpty();
      this.phase = 'choose';
      this.changed();
    }
  }

  /** Whether the account has nothing synced yet, so the choice can be worded for it. */
  private async remoteIsEmpty(): Promise<boolean | null> {
    try {
      const page = (await this.client().pull(0)) as { changes?: readonly unknown[] };
      return (page.changes?.length ?? 1) === 0;
    } catch {
      return null;
    }
  }

  /** What to do with the data already on this device when joining an account. */
  async choose(mode: 'merge' | 'replace' | 'overwrite' | 'later'): Promise<void> {
    if (this.saved === undefined) return;
    if (mode === 'later') {
      await this.signOut();
      return;
    }
    // Overwrite: the account's data is deleted (every other device starts again from what this
    // one uploads), then this device's data goes up as in a merge.
    if (mode === 'overwrite') await this.client().resetData();
    await this.op('link', {
      userId: this.saved.userId,
      mode: mode === 'overwrite' ? 'merge' : mode,
    });
    await this.joined();
  }

  private async joined(): Promise<void> {
    this.phase = 'signedIn';
    this.error = null;
    this.remoteEmpty = null;
    await this.refreshStatus();
    this.follow();
    this.changed();
    // Signed in while choosing: this profile becomes the remote account's copy at the next start.
    if (this.deps.device?.mode() === 'none') this.deps.device.request('adoptGate');
  }

  /** Changes which account this computer uses; the app restarts to carry it out. */
  async device(op: DeviceOp): Promise<void> {
    const hooks = this.deps.device;
    if (hooks === undefined) return;
    // The server forgets this device; the copy of the account on this computer goes at the restart.
    if (op === 'removeRemote' || op === 'remoteToLocal') {
      await this.client()
        .signOut()
        .catch(() => undefined);
    }
    hooks.request(op);
  }

  async signOut(): Promise<void> {
    await this.client()
      .signOut()
      .catch(() => undefined);
    await this.forget();
    // Offer the built-in server again, not the one just left (it may be an old address).
    this.server = this.deps.defaultServer;
    this.error = null;
    this.changed();
  }

  // ---- syncing ------------------------------------------------------------------------------------

  /** Sync now, every minute, and whenever the server says another device wrote something. */
  private follow(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.syncNow(), 60_000);
    this.listening?.abort();
    const listening = new AbortController();
    this.listening = listening;
    const listen = async (): Promise<void> => {
      while (!listening.signal.aborted) {
        try {
          await this.client().events(() => {
            this.poke(500);
          }, listening.signal);
        } catch (e) {
          // Offline: the timer still tries.
          await this.ended(e);
        }
        await new Promise((resolve) => {
          // A pause must not keep a Node process alive; a browser timer has no such thing.
          const timer = setTimeout(resolve, 15_000) as unknown as { unref?: () => void };
          timer.unref?.();
        });
      }
    };
    void listen();
    void this.syncNow();
  }

  /** Something changed on this device: sync shortly, once the burst is over. */
  poke(delayMs = 2000): void {
    if (this.phase !== 'signedIn') return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.syncNow(), delayMs);
  }

  syncNow(): Promise<void> {
    if (this.phase !== 'signedIn') return Promise.resolve();
    if (this.running !== undefined) {
      this.again = true;
      return this.running;
    }
    this.running = this.run().finally(() => {
      this.running = undefined;
      this.changed();
      if (this.again) {
        this.again = false;
        this.poke(0);
      }
    });
    this.changed();
    return this.running;
  }

  private async run(): Promise<void> {
    const client = this.client();
    const store: LocalStore = {
      pending: (limit) => this.op('pending', { limit }),
      settle: (ops, results) => this.op('settle', { ops, results }),
      cursor: () => this.op('cursor'),
      apply: (page) => this.op('apply', { page }),
      reset: () => this.op('reset'),
      wipe: () => this.op('wipeSynced'),
    };
    try {
      await syncOnce(store, {
        push: async (ops) => (await client.push(ops)) as PushResult[],
        pull: async (cursor) => {
          try {
            return (await client.pull(cursor)) as PullPage;
          } catch (e) {
            if (e instanceof ApiError && e.code === 'RESYNC_REQUIRED') return 'resync';
            if (e instanceof ApiError && e.code === 'ACCOUNT_RESET') return 'wiped';
            throw e;
          }
        },
      });
      this.lastSyncAt = this.now();
      this.error = null;
    } catch (e) {
      await this.ended(e);
      if (this.phase === 'signedIn') this.error = e instanceof Error ? e.message : String(e);
    }
    await this.refreshStatus();
  }

  // ---- the rest of the account screen ---------------------------------------------------------------

  async issues(): Promise<SyncProblems> {
    return {
      conflicts: await this.op('conflicts'),
      problems: await this.op('problems'),
    };
  }

  async dismiss(id: string): Promise<void> {
    await this.op('dismiss', { id });
    await this.refreshStatus();
    this.changed();
  }

  async dismissAll(): Promise<void> {
    await this.op('dismissAll');
    await this.refreshStatus();
    this.changed();
  }

  devices(): Promise<AccountDevices> {
    return this.client().devices();
  }
  async removeDevice(id: string, wipe: boolean): Promise<void> {
    await this.client().removeDevice(id, wipe);
  }
  exportAccount(): Promise<string> {
    return this.client().exportAccount();
  }

  /** Deletes the account on the server. The data on this device stays. */
  async deleteAccount(confirmEmail: string): Promise<void> {
    await this.client().deleteAccount(confirmEmail);
    await this.forget();
    await this.op('unlink');
    await this.refreshStatus();
    this.changed();
  }

  /**
   * Returns what the account has installed elsewhere but not here. The browser installs these by
   * itself, with the approval they already have; this list is for the rest.
   */
  async otherExtensions(
    local: readonly {
      id: string;
      name: string;
      version: string;
      enabled: boolean;
      capabilities: readonly string[];
    }[],
  ): Promise<OtherExtension[]> {
    const client = this.api();
    if (client === undefined) return [];
    const here = new Set(local.map((e) => e.id));
    const { installations } = await client.installations();
    // The extension runtime reports how each one was approved; only what it has not reported yet
    // is added here, so that a thinner record never replaces a fuller one.
    const known = new Set(installations.map((i) => i.id));
    for (const { id, ...rest } of local)
      if (!known.has(id)) await client.saveInstallation(id, rest);
    return installations
      .filter((i) => !here.has(i.id))
      .map((i) => ({ id: i.id, name: i.data.name, version: i.data.version }));
  }

  /** Whose data is being worked on; undefined when signed out. */
  userId(): string | undefined {
    return this.phase === 'signedIn' ? this.saved?.userId : undefined;
  }

  /** For features that need the server (AI, job leases). Undefined when signed out. */
  api(): ApiClient | undefined {
    return this.phase === 'signedIn' ? this.client() : undefined;
  }
}
