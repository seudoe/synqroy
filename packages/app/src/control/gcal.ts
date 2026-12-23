/**
 * The Google Calendar sync, as the main process runs it. Google's sign-in goes through the server
 * (which holds the client secret) and hands this app a refresh token; from then on this talks to
 * Google's Calendar API directly. The calendar side — what is matched, what to send, what arrived —
 * lives in the data service (`data/gcalData.ts`); this only moves things between the two.
 */
import type { GcalConfig, Plan, PlanEntry } from '../data/gcalData.js';
import type { IpcResult } from '../ipc/define.js';
import type { GcalCalendar, GcalNotice, GcalSettings, GcalState } from '../ipc/gcal.js';

const API = 'https://www.googleapis.com/calendar/v3';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
/** How often Google is checked: often while the window is on screen, rarely otherwise. */
const POLL_MS = 2 * 60_000;
const WATCH_MS = 20_000;
const PUSH_DELAY_MS = 3000;
const BACK_DAYS = 90;
const MAX_ROUNDS = 50;

/** A short-lived listener on this computer that Google's sign-in comes back to. */
export interface Loopback {
  readonly port: number;
  /** Resolves with what the redirect carried; rejects when closed or timed out. */
  readonly result: Promise<{ ticket: string | null; error: string | null; state: string | null }>;
  close(): void;
}

export interface GcalDeps {
  /** The data service's Google Calendar operations. */
  data(op: string, args?: unknown): Promise<IpcResult<unknown>>;
  server(): string;
  open(url: string): Promise<void>;
  listen(): Promise<Loopback>;
  token: {
    load(): Promise<string | undefined>;
    save(token: string): Promise<void>;
    clear(): Promise<void>;
  };
  emit(state: GcalState): void;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => string;
  /** Polling and the delay before a push; tests turn them off. */
  timers?: boolean;
}

/** A failure whose message is for the person. */
class GcalError extends Error {}
class Gone extends Error {}

interface Page {
  items?: unknown[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export class GcalController {
  private access: { token: string; until: number } | undefined;
  private connected = false;
  private busy = false;
  private calendars: GcalCalendar[] = [];
  private box: Loopback | undefined;
  private running: Promise<void> | undefined;
  private again: 'full' | 'push' | undefined;
  /** Something other than the background check asked for the run that is waiting. */
  private againLoud = false;
  private notice: GcalNotice | null = null;
  /** The last failure the background check reported, so it is not repeated every two minutes. */
  private quietFailure = '';
  private delay: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  /** The window is on screen, so Google is checked more often. */
  private watching = false;
  private lastFull = 0;

  constructor(private readonly deps: GcalDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private get request(): typeof fetch {
    return this.deps.fetch ?? fetch;
  }
  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? ((n) => new Promise((r) => setTimeout(r, n))))(ms);
  }

  private async call(op: string, args?: unknown): Promise<unknown> {
    const r = await this.deps.data(op, args);
    if (!r.ok) throw new GcalError(r.error.message);
    return r.value;
  }
  private config(): Promise<GcalConfig> {
    return this.call('config') as Promise<GcalConfig>;
  }
  private async setConfig(patch: Record<string, unknown>): Promise<void> {
    await this.call('setConfig', { patch });
  }

  async state(): Promise<GcalState> {
    const cfg = await this.config();
    let counts = { linked: 0, toSend: 0, toRemove: 0 };
    if (this.connected) {
      try {
        counts = (await this.call('counts')) as typeof counts;
      } catch {
        /* the numbers are only a hint */
      }
    }
    return {
      connected: this.connected,
      connecting: this.box !== undefined,
      account: cfg.account,
      enabled: this.connected && cfg.enabled,
      calendarId: cfg.calendarId,
      calendars: this.calendars,
      mode: cfg.mode,
      folders: cfg.folders,
      syncing: this.busy,
      lastSync: cfg.lastSync,
      lastError: cfg.lastError,
      notice: this.notice,
      ...counts,
    };
  }

  private async push(): Promise<void> {
    try {
      this.deps.emit(await this.state());
    } catch {
      /* nobody is listening, or the data service is going away */
    }
  }

  /** On app start: pick up the saved sign-in, check Google for changes, and keep checking. */
  async start(): Promise<void> {
    this.connected = (await this.deps.token.load()) !== undefined;
    if (!this.connected) return;
    void this.loadCalendars().then(
      () => this.push(),
      () => undefined,
    );
    this.schedule();
    const cfg = await this.config();
    if (cfg.enabled) void this.run('full');
  }

  /** Check again every so often; sooner while the window is on screen. */
  private schedule(): void {
    if (this.poll !== undefined) clearInterval(this.poll);
    this.poll = undefined;
    if (!this.connected || this.deps.timers === false) return;
    this.poll = setInterval(() => void this.run('full', true), this.watching ? WATCH_MS : POLL_MS);
    (this.poll as { unref?: () => void }).unref?.();
  }

  /** The window came on screen or went away: change how often Google is checked. */
  setWatching(watching: boolean): void {
    if (this.watching === watching) return;
    this.watching = watching;
    this.schedule();
    // Coming back to the window: catch up now if the last check is not fresh.
    if (watching && this.connected && this.now() - this.lastFull >= WATCH_MS) {
      void this.config().then((cfg) => {
        if (cfg.enabled) void this.run('full', true);
      });
    }
  }

  stop(): void {
    if (this.poll !== undefined) clearInterval(this.poll);
    if (this.delay !== undefined) clearTimeout(this.delay);
    this.box?.close();
  }

  /** Something in the calendar changed: send it to Google shortly. */
  onChange(): void {
    if (!this.connected) return;
    if (this.delay !== undefined) clearTimeout(this.delay);
    const go = (): void => {
      this.delay = undefined;
      void this.run('push');
    };
    if (this.deps.timers === false) go();
    else {
      this.delay = setTimeout(go, PUSH_DELAY_MS);
      (this.delay as { unref?: () => void }).unref?.();
    }
  }

  // --- sign-in ---

  async connect(): Promise<GcalState> {
    if (this.box !== undefined) return this.state();
    const state = (
      this.deps.random ?? (() => Math.random().toString(36).slice(2) + Date.now().toString(36))
    )();
    let box: Loopback;
    try {
      box = await this.deps.listen();
    } catch {
      await this.setConfig({ lastError: 'Could not start the sign-in on this computer.' });
      return this.state();
    }
    this.box = box;
    await this.push();
    try {
      await this.deps.open(
        `${this.deps.server()}/v1/gcal/start?port=${String(box.port)}&state=${encodeURIComponent(state)}`,
      );
      await this.link(await box.result, state);
    } catch (e) {
      // Closing the box on purpose (cancel) is not an error.
      if (!(e instanceof Error && e.message === 'closed')) {
        await this.setConfig({ lastError: this.explain(e) });
      }
    } finally {
      box.close();
      this.box = undefined;
    }
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  /** What Google's sign-in brought back, turned into a link. Throws what the person should read. */
  private async link(
    back: { ticket: string | null; error: string | null; state: string | null },
    state: string,
  ): Promise<void> {
    if (back.error !== null) {
      throw new GcalError(
        back.error === 'denied'
          ? 'Google was not given permission. Connect again and allow access to your calendar.'
          : back.error === 'scope'
            ? 'The calendar permission was not ticked on Google’s screen. Connect again and tick it.'
            : 'Google sign-in did not work. Try again in a moment.',
      );
    }
    if (back.state !== state || back.ticket === null) {
      throw new GcalError('That sign-in was not one Synqroy asked for. Try again.');
    }
    const res = await this.request(`${this.deps.server()}/v1/gcal/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: back.ticket }),
    });
    if (!res.ok) throw new GcalError('Google sign-in took too long. Try again.');
    const got = (await res.json()) as {
      refreshToken: string;
      accessToken: string;
      expiresIn: number;
    };
    await this.deps.token.save(got.refreshToken);
    this.access = { token: got.accessToken, until: this.now() + got.expiresIn * 1000 };
    this.connected = true;
    await this.call('reset');
    await this.loadCalendars();
    const main = this.calendars.find((c) => c.primary) ?? this.calendars[0];
    await this.setConfig({
      calendarId: main?.id ?? 'primary',
      calendarZone: main?.zone ?? 'UTC',
      account: main?.id ?? '',
      enabled: false,
      lastError: '',
      lastSync: '',
    });
    if (this.poll === undefined) this.schedule();
  }

  /**
   * A browser leaves the page for Google's sign-in, so the answer arrives on a fresh page load: this
   * finishes what `connect` started.
   */
  async completeReturn(
    back: { ticket: string | null; error: string | null; state: string | null },
    state: string,
  ): Promise<GcalState> {
    try {
      await this.link(back, state);
    } catch (e) {
      await this.setConfig({ lastError: this.explain(e) });
    }
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  cancelConnect(): void {
    this.box?.close();
  }

  async disconnect(): Promise<GcalState> {
    const token = await this.deps.token.load();
    if (token !== undefined) {
      // Best effort: Google forgets the permission too. Offline, it is still gone from here.
      await this.request(`${REVOKE}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(
        () => undefined,
      );
    }
    await this.deps.token.clear();
    await this.call('reset');
    await this.setConfig({ enabled: false, account: '', lastSync: '', lastError: '' });
    this.connected = false;
    this.access = undefined;
    this.calendars = [];
    if (this.poll !== undefined) clearInterval(this.poll);
    this.poll = undefined;
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  async configure(patch: GcalSettings): Promise<GcalState> {
    const before = await this.config();
    const next: Record<string, unknown> = { ...patch };
    if (patch.calendarId !== undefined && patch.calendarId !== before.calendarId) {
      const pick = this.calendars.find((c) => c.id === patch.calendarId);
      next.calendarZone = pick?.zone ?? 'UTC';
      // Another calendar is a new start: nothing is matched yet.
      await this.call('reset');
    }
    await this.setConfig(next);
    if (this.connected && (await this.config()).enabled) void this.run('full');
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  async syncNow(): Promise<GcalState> {
    await this.run('full');
    return this.state();
  }

  // --- the run ---

  /** One run at a time; a request that arrives during one is done straight after it. */
  run(mode: 'full' | 'push', background = false): Promise<void> {
    if (this.running !== undefined) {
      this.again = mode === 'full' || this.again === 'full' ? 'full' : 'push';
      this.againLoud = this.againLoud || !background;
      // Done when the run that follows this request is done, not only the one under way.
      return this.running.then(() => this.running);
    }
    const current = this.cycle(mode, background).finally(() => {
      this.running = undefined;
      const next = this.again;
      const loud = this.againLoud;
      this.again = undefined;
      this.againLoud = false;
      if (next !== undefined) void this.run(next, !loud);
    });
    this.running = current;
    return current;
  }

  /**
   * Remember how a run ended, for the toast. The background check says nothing when it worked, and
   * says a failure once until something changes.
   */
  private report(ok: boolean, text: string, background: boolean): void {
    if (background) {
      if (ok) {
        this.quietFailure = '';
        return;
      }
      if (text === this.quietFailure) return;
      this.quietFailure = text;
    } else if (ok) this.quietFailure = '';
    this.notice = { id: (this.notice?.id ?? 0) + 1, at: this.now(), ok, text };
  }

  /** How many items are the same thing twice, for the tab to offer a clean-up. */
  async duplicates(): Promise<{ count: number }> {
    return (await this.call('duplicates')) as { count: number };
  }

  /** Moves the extra copies to the Trash, where they can still be restored. */
  async removeDuplicates(): Promise<{ removed: number }> {
    const out = (await this.call('removeDuplicates')) as { removed: number };
    // The Trash removals go to Google on the next check.
    this.onChange();
    return out;
  }

  private async cycle(mode: 'full' | 'push', background: boolean): Promise<void> {
    const cfg = await this.config();
    if (!this.connected || !cfg.enabled) return;
    this.busy = true;
    await this.push();
    try {
      if (mode === 'full') {
        await this.pull(cfg);
        this.lastFull = this.now();
      }
      const failed = await this.send(cfg);
      const problem =
        failed === 0
          ? ''
          : `${String(failed)} ${failed === 1 ? 'event' : 'events'} could not be sent to Google.`;
      await this.setConfig({ lastSync: new Date(this.now()).toISOString(), lastError: problem });
      this.report(problem === '', problem, background);
    } catch (e) {
      const text = this.explain(e);
      await this.setConfig({ lastError: text }).catch(() => undefined);
      this.report(false, text, background);
    } finally {
      this.busy = false;
      await this.push();
    }
  }

  private explain(e: unknown): string {
    if (e instanceof GcalError) return e.message;
    if (e instanceof TypeError) return 'Could not reach Google. It will try again.';
    return `Syncing stopped: ${e instanceof Error ? e.message : String(e)}`;
  }

  // --- Google ---

  private async accessToken(): Promise<string> {
    if (this.access !== undefined && this.access.until - 60_000 > this.now()) {
      return this.access.token;
    }
    const refresh = await this.deps.token.load();
    if (refresh === undefined) {
      this.connected = false;
      throw new GcalError('Google is not connected. Connect it again.');
    }
    const res = await this.request(`${this.deps.server()}/v1/gcal/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: refresh }),
    });
    if (res.status === 400) {
      // Access was taken away on Google’s side.
      await this.deps.token.clear();
      this.connected = false;
      this.access = undefined;
      throw new GcalError('Google access was removed. Connect again to keep syncing.');
    }
    if (!res.ok) throw new GcalError('Could not get access from Google. It will try again.');
    const got = (await res.json()) as { accessToken: string; expiresIn: number };
    this.access = { token: got.accessToken, until: this.now() + got.expiresIn * 1000 };
    return got.accessToken;
  }

  /** A call to Google, with one new sign-in token on a 401 and a few waits on 429 and 5xx. */
  private async google(path: string, init: RequestInit = {}): Promise<Response> {
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const res = await this.request(`${API}${path}`, {
        ...init,
        headers: {
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          authorization: `Bearer ${await this.accessToken()}`,
        },
      });
      if (res.status === 401 && !renewed) {
        renewed = true;
        this.access = undefined;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      return res;
    }
  }

  private async fail(res: Response, what: string): Promise<never> {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      detail = body.error?.message ?? '';
    } catch {
      /* no body */
    }
    throw new GcalError(
      `Google refused ${what} (${String(res.status)})${detail === '' ? '.' : `: ${detail.slice(0, 200)}`}`,
    );
  }

  private async loadCalendars(): Promise<void> {
    const res = await this.google('/users/me/calendarList?minAccessRole=writer&maxResults=250');
    if (!res.ok) await this.fail(res, 'the list of calendars');
    const body = (await res.json()) as {
      items?: {
        id: string;
        summary?: string;
        summaryOverride?: string;
        primary?: boolean;
        timeZone?: string;
      }[];
    };
    this.calendars = (body.items ?? [])
      .map((c) => ({
        id: c.id,
        name: c.summaryOverride ?? c.summary ?? c.id,
        primary: c.primary === true,
        zone: c.timeZone ?? 'UTC',
      }))
      .sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  /** What changed in Google since last time (or the last three months, the first time). */
  private async pull(cfg: GcalConfig): Promise<void> {
    const calendar = encodeURIComponent(cfg.calendarId);
    let token = ((await this.call('token')) as { token: string | null }).token;
    for (let attempt = 0; attempt < 2; attempt++) {
      let page: string | undefined;
      let next: string | undefined;
      try {
        do {
          const q = new URLSearchParams({
            showDeleted: 'true',
            singleEvents: 'false',
            maxResults: '250',
          });
          if (token !== null) q.set('syncToken', token);
          else q.set('timeMin', new Date(this.now() - BACK_DAYS * 86_400_000).toISOString());
          if (page !== undefined) q.set('pageToken', page);
          const res = await this.google(`/calendars/${calendar}/events?${q.toString()}`);
          if (res.status === 410) throw new Gone();
          if (!res.ok) await this.fail(res, 'the list of events');
          const body = (await res.json()) as Page;
          await this.call('remote', { events: body.items ?? [] });
          page = body.nextPageToken;
          next = body.nextSyncToken ?? next;
        } while (page !== undefined);
        if (next !== undefined) await this.call('setToken', { token: next });
        return;
      } catch (e) {
        if (e instanceof Gone && token !== null) {
          // Google no longer knows where we were: read it all again.
          token = null;
          await this.call('setToken', {});
          continue;
        }
        throw e;
      }
    }
  }

  /** Sends what changed here; returns how many events Google would not take. */
  private async send(cfg: GcalConfig): Promise<number> {
    const calendar = encodeURIComponent(cfg.calendarId);
    const failed = new Set<string>();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const plan = (await this.call('plan')) as Plan;
      const creates = plan.creates.filter((e) => !failed.has(e.itemId));
      const updates = plan.updates.filter((e) => !failed.has(e.itemId));
      const deletes = plan.deletes.filter((e) => !failed.has(e.itemId));
      if (creates.length + updates.length + deletes.length === 0) break;

      const pushed: {
        itemId: string;
        googleId: string;
        etag?: string;
        revision: number;
        hash: string;
      }[] = [];
      const unlink: string[] = [];
      const done = async (res: Response, entry: PlanEntry): Promise<void> => {
        const got = (await res.json()) as { id: string; etag?: string };
        pushed.push({
          itemId: entry.itemId,
          googleId: got.id,
          ...(got.etag === undefined ? {} : { etag: got.etag }),
          revision: entry.revision,
          hash: entry.hash,
        });
      };

      for (const e of creates) {
        const res = await this.google(`/calendars/${calendar}/events`, {
          method: 'POST',
          body: JSON.stringify(e.event),
        });
        if (res.ok) await done(res, e);
        else if (res.status >= 500 || res.status === 429) await this.fail(res, 'an event');
        else failed.add(e.itemId);
      }
      for (const e of updates) {
        const res = await this.google(
          `/calendars/${calendar}/events/${encodeURIComponent(e.googleId ?? '')}`,
          { method: 'PATCH', body: JSON.stringify(e.event) },
        );
        if (res.ok) await done(res, e);
        else if (res.status === 404 || res.status === 410) unlink.push(e.itemId);
        else if (res.status >= 500 || res.status === 429) await this.fail(res, 'an event');
        else failed.add(e.itemId);
      }
      for (const d of deletes) {
        const res = await this.google(
          `/calendars/${calendar}/events/${encodeURIComponent(d.googleId)}`,
          { method: 'DELETE' },
        );
        if (res.status >= 500 || res.status === 429) await this.fail(res, 'an event');
        // Gone, or not ours to remove: either way it stops being matched.
        unlink.push(d.itemId);
      }
      if (pushed.length > 0) await this.call('pushed', { entries: pushed });
      if (unlink.length > 0) await this.call('unlink', { itemIds: unlink });
    }
    return failed.size;
  }
}
