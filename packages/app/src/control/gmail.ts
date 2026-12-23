/**
 * The Gmail tab, as the main process (or the browser) runs it. Google's sign-in goes through the
 * server, which holds the client secret and hands this a refresh token; from then on this reads mail
 * from Gmail directly, and only reads: the permission asked for cannot send, change or delete.
 *
 * What a message says is first read here, without any AI, where it states it outright (a calendar
 * invite, or the event markup of a booking). Only mail with nothing of that kind, and with words
 * that look like a plan, is sent to the AI, one message at a time. What was found goes to the data
 * service (`data/gmailData.ts`), which keeps the event and a link, never the email.
 */
import { captureMessage } from '@synqroy/ai';
import { ApiError, type ApiClient } from '@synqroy/api-client';
import { CAPTURE_JSON_SCHEMA } from '@synqroy/core';
import type { ApplyResult, Category, GmailConfig } from '../data/gmailData.js';
import type { IpcResult } from '../ipc/define.js';
import type { GmailNotice, GmailSettings, GmailState, GmailSuggestion } from '../ipc/gmail.js';
import type { Loopback } from './gcal.js';
import {
  forAi,
  fromInvites,
  fromMarkup,
  readMessage,
  worthReading,
  type GmailMessage,
  type ParsedMail,
  type Structured,
} from './gmailMime.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
/** How often Gmail is checked: often while the window is on screen, rarely otherwise. */
const POLL_MS = 5 * 60_000;
const WATCH_MS = 60_000;
/** Messages read in one check; the rest wait for the next one. */
const MAX_PER_RUN = 30;
const MAX_LISTED = 200;

export interface GmailDeps {
  /** The data service's Gmail operations. */
  data(op: string, args?: unknown): Promise<IpcResult<unknown>>;
  server(): string;
  open(url: string): Promise<void>;
  listen(): Promise<Loopback>;
  token: {
    load(): Promise<string | undefined>;
    save(token: string): Promise<void>;
    clear(): Promise<void>;
  };
  emit(state: GmailState): void;
  /** The server's AI, once the person is signed in to Synqroy. */
  ai(): Pick<ApiClient, 'aiMail'> | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => string;
  /** The person's time zone and language. */
  context?: () => { zone: string; locale: string };
  /** Polling; tests turn it off. */
  timers?: boolean;
}

/** A failure whose message is for the person. */
class GmailError extends Error {}
class Gone extends Error {}
/** The AI cannot be used now (no allowance left, or no account); the message can wait. */
class AiStopped extends Error {}

const CATEGORY_LABELS: Readonly<Record<string, Category>> = {
  CATEGORY_PERSONAL: 'primary',
  CATEGORY_UPDATES: 'updates',
  CATEGORY_FORUMS: 'forums',
  CATEGORY_SOCIAL: 'social',
  CATEGORY_PROMOTIONS: 'promotions',
};
const SKIPPED_LABELS = ['SPAM', 'TRASH', 'DRAFT'];

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

export class GmailController {
  private access: { token: string; until: number } | undefined;
  private connected = false;
  private busy = false;
  private box: Loopback | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private againLoud = false;
  private notice: GmailNotice | null = null;
  private quietFailure = '';
  private poll: ReturnType<typeof setInterval> | undefined;
  private watching = false;
  private lastRun = 0;
  private noAccount = false;

  constructor(private readonly deps: GmailDeps) {}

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
    if (!r.ok) throw new GmailError(r.error.message);
    return r.value;
  }
  private config(): Promise<GmailConfig> {
    return this.call('config') as Promise<GmailConfig>;
  }
  private async setConfig(patch: Record<string, unknown>): Promise<void> {
    await this.call('setConfig', { patch });
  }

  async state(): Promise<GmailState> {
    const cfg = await this.config();
    let counts = { added: 0, waiting: 0 };
    try {
      counts = (await this.call('counts')) as typeof counts;
    } catch {
      /* the numbers are only a hint */
    }
    return {
      connected: this.connected,
      connecting: this.box !== undefined,
      account: cfg.account,
      enabled: this.connected && cfg.enabled,
      categories: cfg.categories,
      read: cfg.read,
      approval: cfg.approval,
      blocked: cfg.blocked,
      backDays: cfg.backDays,
      syncing: this.busy,
      lastSync: cfg.lastSync,
      lastError: cfg.lastError,
      needsAccount: this.deps.ai() === undefined || this.noAccount,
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

  /** On app start: pick up the saved sign-in, check for new mail, and keep checking. */
  async start(): Promise<void> {
    this.connected = (await this.deps.token.load()) !== undefined;
    if (!this.connected) return;
    this.schedule();
    const cfg = await this.config();
    if (cfg.enabled) void this.run(true);
  }

  private schedule(): void {
    if (this.poll !== undefined) clearInterval(this.poll);
    this.poll = undefined;
    if (!this.connected || this.deps.timers === false) return;
    this.poll = setInterval(() => void this.run(true), this.watching ? WATCH_MS : POLL_MS);
    (this.poll as { unref?: () => void }).unref?.();
  }

  /** The window came on screen or went away: change how often Gmail is checked. */
  setWatching(watching: boolean): void {
    if (this.watching === watching) return;
    this.watching = watching;
    this.schedule();
    if (watching && this.connected && this.now() - this.lastRun >= WATCH_MS) {
      void this.config().then((cfg) => {
        if (cfg.enabled) void this.run(true);
      });
    }
  }

  stop(): void {
    if (this.poll !== undefined) clearInterval(this.poll);
    this.box?.close();
  }

  // --- sign-in ---

  async connect(): Promise<GmailState> {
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
        `${this.deps.server()}/v1/gcal/start?port=${String(box.port)}&state=${encodeURIComponent(state)}&service=gmail`,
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

  private async link(
    back: { ticket: string | null; error: string | null; state: string | null },
    state: string,
  ): Promise<void> {
    if (back.error !== null) {
      throw new GmailError(
        back.error === 'denied'
          ? 'Google was not given permission. Connect again and allow Synqroy to read your mail.'
          : back.error === 'scope'
            ? 'The mail permission was not ticked on Google’s screen. Connect again and tick it.'
            : 'Google sign-in did not work. Try again in a moment.',
      );
    }
    if (back.state !== state || back.ticket === null) {
      throw new GmailError('That sign-in was not one Synqroy asked for. Try again.');
    }
    const res = await this.request(`${this.deps.server()}/v1/gcal/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: back.ticket }),
    });
    if (!res.ok) throw new GmailError('Google sign-in took too long. Try again.');
    const got = (await res.json()) as {
      refreshToken: string;
      accessToken: string;
      expiresIn: number;
    };
    await this.deps.token.save(got.refreshToken);
    this.access = { token: got.accessToken, until: this.now() + got.expiresIn * 1000 };
    this.connected = true;
    const profile = await this.profile();
    const before = await this.config();
    // Another mailbox is a new start; the same one picks up where it was.
    if (before.account !== '' && before.account !== profile.emailAddress) await this.call('reset');
    await this.setConfig({
      account: profile.emailAddress,
      enabled: false,
      historyId: '',
      lastError: '',
      lastSync: '',
    });
    if (this.poll === undefined) this.schedule();
  }

  /** A browser leaves the page for Google's sign-in, so the answer arrives on a fresh page load. */
  async completeReturn(
    back: { ticket: string | null; error: string | null; state: string | null },
    state: string,
  ): Promise<GmailState> {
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

  async disconnect(): Promise<GmailState> {
    const token = await this.deps.token.load();
    if (token !== undefined) {
      // Best effort: Google forgets the permission too. Offline, it is still gone from here.
      await this.request(`${REVOKE}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(
        () => undefined,
      );
    }
    await this.deps.token.clear();
    await this.setConfig({
      enabled: false,
      account: '',
      historyId: '',
      lastSync: '',
      lastError: '',
    });
    this.connected = false;
    this.access = undefined;
    if (this.poll !== undefined) clearInterval(this.poll);
    this.poll = undefined;
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  async configure(patch: GmailSettings): Promise<GmailState> {
    const before = await this.config();
    await this.setConfig(patch as Record<string, unknown>);
    if (patch.enabled === true && !before.enabled) await this.setConfig({ historyId: '' });
    if (this.connected && (await this.config()).enabled && patch.enabled !== false) {
      void this.run(patch.enabled === true ? false : true);
    }
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  async syncNow(): Promise<GmailState> {
    await this.run(false);
    return this.state();
  }

  async suggestions(): Promise<GmailSuggestion[]> {
    return (await this.call('suggestions')) as GmailSuggestion[];
  }

  async accept(keys?: string[]): Promise<GmailState> {
    await this.call('accept', { keys });
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  async dismiss(keys?: string[]): Promise<GmailState> {
    await this.call('dismiss', { keys });
    const out = await this.state();
    this.deps.emit(out);
    return out;
  }

  // --- the run ---

  /** One run at a time; a request that arrives during one is done straight after it. */
  run(background: boolean): Promise<void> {
    if (this.running !== undefined) {
      this.again = true;
      this.againLoud = this.againLoud || !background;
      return this.running.then(() => this.running);
    }
    const current = this.cycle(background).finally(() => {
      this.running = undefined;
      const next = this.again;
      const loud = this.againLoud;
      this.again = false;
      this.againLoud = false;
      if (next) void this.run(!loud);
    });
    this.running = current;
    return current;
  }

  /**
   * Remember how a run ended, for the toast. The background check says nothing when it found
   * nothing, and says a failure once until something changes.
   */
  private report(
    ok: boolean,
    text: string,
    found: { added: number; queued: number },
    background: boolean,
  ): void {
    const something = found.added + found.queued > 0;
    if (background) {
      if (ok) {
        this.quietFailure = '';
        if (!something) return;
      } else {
        if (text === this.quietFailure) return;
        this.quietFailure = text;
      }
    } else if (ok) this.quietFailure = '';
    this.notice = {
      id: (this.notice?.id ?? 0) + 1,
      at: this.now(),
      ok,
      text,
      added: found.added,
      queued: found.queued,
    };
  }

  private async cycle(background: boolean): Promise<void> {
    const cfg = await this.config();
    if (!this.connected || !cfg.enabled) return;
    this.busy = true;
    await this.push();
    const found = { added: 0, queued: 0 };
    try {
      const problem = await this.check(cfg, found);
      await this.setConfig({ lastSync: new Date(this.now()).toISOString(), lastError: problem });
      this.lastRun = this.now();
      const text =
        problem !== ''
          ? problem
          : found.added + found.queued === 0
            ? 'No new events in your mail.'
            : [
                found.added > 0 ? `${plural(found.added, 'event', 'events')} added from Gmail` : '',
                found.queued > 0 ? `${plural(found.queued, 'event', 'events')} to review` : '',
              ]
                .filter((x) => x !== '')
                .join(', ');
      this.report(problem === '', text, found, background);
    } catch (e) {
      const text = this.explain(e);
      await this.setConfig({ lastError: text }).catch(() => undefined);
      this.report(false, text, found, background);
    } finally {
      this.busy = false;
      await this.push();
    }
  }

  private explain(e: unknown): string {
    if (e instanceof GmailError) return e.message;
    if (e instanceof TypeError) return 'Could not reach Google. It will try again.';
    return `Reading mail stopped: ${e instanceof Error ? e.message : String(e)}`;
  }

  // --- Google ---

  private async accessToken(): Promise<string> {
    if (this.access !== undefined && this.access.until - 60_000 > this.now()) {
      return this.access.token;
    }
    const refresh = await this.deps.token.load();
    if (refresh === undefined) {
      this.connected = false;
      throw new GmailError('Google is not connected. Connect it again.');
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
      throw new GmailError('Google access was removed. Connect again to keep reading mail.');
    }
    if (!res.ok) throw new GmailError('Could not get access from Google. It will try again.');
    const got = (await res.json()) as { accessToken: string; expiresIn: number };
    this.access = { token: got.accessToken, until: this.now() + got.expiresIn * 1000 };
    return got.accessToken;
  }

  /** A call to Google, with one new sign-in token on a 401 and a few waits on 429 and 5xx. */
  private async google(path: string): Promise<Response> {
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const res = await this.request(`${API}${path}`, {
        headers: { authorization: `Bearer ${await this.accessToken()}` },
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
    throw new GmailError(
      `Google refused ${what} (${String(res.status)})${detail === '' ? '.' : `: ${detail.slice(0, 200)}`}`,
    );
  }

  private async profile(): Promise<{ emailAddress: string; historyId: string }> {
    const res = await this.google('/profile');
    if (!res.ok) await this.fail(res, 'the mailbox');
    return (await res.json()) as { emailAddress: string; historyId: string };
  }

  /** Message ids matching a Gmail search, newest first. */
  private async list(query: string): Promise<string[]> {
    const ids: string[] = [];
    let page: string | undefined;
    do {
      const q = new URLSearchParams({ q: query, maxResults: '100' });
      if (page !== undefined) q.set('pageToken', page);
      const res = await this.google(`/messages?${q.toString()}`);
      if (!res.ok) await this.fail(res, 'the list of messages');
      const body = (await res.json()) as { messages?: { id: string }[]; nextPageToken?: string };
      for (const m of body.messages ?? []) ids.push(m.id);
      page = body.nextPageToken;
    } while (page !== undefined && ids.length < MAX_LISTED);
    return ids.slice(0, MAX_LISTED);
  }

  /** What arrived since `historyId`, and where the mailbox is now. */
  private async since(historyId: string): Promise<{ ids: string[]; historyId: string }> {
    const ids: string[] = [];
    let page: string | undefined;
    let latest = historyId;
    do {
      const q = new URLSearchParams({
        startHistoryId: historyId,
        historyTypes: 'messageAdded',
        maxResults: '500',
      });
      if (page !== undefined) q.set('pageToken', page);
      const res = await this.google(`/history?${q.toString()}`);
      if (res.status === 404) throw new Gone();
      if (!res.ok) await this.fail(res, 'the new mail');
      const body = (await res.json()) as {
        history?: { messagesAdded?: { message: { id: string; labelIds?: string[] } }[] }[];
        historyId?: string;
        nextPageToken?: string;
      };
      for (const h of body.history ?? []) {
        for (const a of h.messagesAdded ?? []) {
          if (a.message.labelIds?.includes('INBOX') === true) ids.push(a.message.id);
        }
      }
      latest = body.historyId ?? latest;
      page = body.nextPageToken;
    } while (page !== undefined);
    return { ids, historyId: latest };
  }

  private async fetchMessage(id: string): Promise<GmailMessage | undefined> {
    const res = await this.google(`/messages/${encodeURIComponent(id)}?format=full`);
    if (res.status === 404) return undefined;
    if (!res.ok) await this.fail(res, 'a message');
    return (await res.json()) as GmailMessage;
  }

  private async attachment(messageId: string, attachmentId: string): Promise<string> {
    const res = await this.google(
      `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (!res.ok) return '';
    const { decodeBase64Url } = await import('./gmailMime.js');
    return decodeBase64Url(((await res.json()) as { data?: string }).data ?? '');
  }

  // --- one check ---

  /** Returns what went wrong for the person, or empty when all went well. */
  private async check(cfg: GmailConfig, found: { added: number; queued: number }): Promise<string> {
    let ids: string[];
    let next: string;
    if (cfg.historyId === '') {
      const profile = await this.profile();
      next = profile.historyId;
      ids = cfg.backDays > 0 ? await this.list(`in:inbox newer_than:${String(cfg.backDays)}d`) : [];
      await this.setConfig({ account: profile.emailAddress });
    } else {
      try {
        const got = await this.since(cfg.historyId);
        ids = got.ids;
        next = got.historyId;
      } catch (e) {
        if (!(e instanceof Gone)) throw e;
        // Google no longer keeps where we were: read what came since the last check instead.
        const profile = await this.profile();
        next = profile.historyId;
        const days =
          cfg.lastSync === ''
            ? 1
            : Math.max(1, Math.ceil((this.now() - Date.parse(cfg.lastSync)) / 86_400_000));
        ids = await this.list(`in:inbox newer_than:${String(days)}d`);
      }
    }

    const fresh = (await this.call('unseen', { ids: [...new Set(ids)] })) as string[];
    const batch = fresh.slice(0, MAX_PER_RUN);
    let stopped = '';
    for (const id of batch) {
      try {
        const got = await this.read(id, cfg);
        found.added += got.added;
        found.queued += got.queued;
      } catch (e) {
        if (!(e instanceof AiStopped)) throw e;
        // Not marked as read, and the check does not move on, so it is tried again later.
        stopped = e.message;
        break;
      }
    }
    if (stopped === '' && fresh.length <= MAX_PER_RUN && next !== cfg.historyId) {
      await this.setConfig({ historyId: next });
    }
    return stopped;
  }

  /** Reads one message and hands what it holds to the calendar. */
  private async read(id: string, cfg: GmailConfig): Promise<ApplyResult> {
    const none: ApplyResult = { added: 0, queued: 0, removed: 0, updated: 0 };
    const message = await this.fetchMessage(id);
    if (message === undefined) return none;
    const mail = readMessage(message);
    if (!this.wanted(mail, cfg)) {
      await this.call('markSeen', { id });
      return none;
    }

    let structured: Structured[] = [];
    if (cfg.read.invites) {
      const texts = [...mail.inviteText];
      for (const a of mail.inviteAttachments.slice(0, 2)) texts.push(await this.attachment(id, a));
      structured = fromInvites(texts);
    }
    if (cfg.read.bookings) structured.push(...fromMarkup(mail.markup));

    let answer: unknown;
    if (structured.length === 0 && cfg.read.ai && !mail.bulk && worthReading(mail)) {
      answer = await this.ask(mail);
    }
    const context = this.context();
    const out = (await this.call('apply', {
      mail: { id, threadId: mail.threadId, from: mail.from, subject: mail.subject },
      structured,
      ...(answer === undefined ? {} : { answer }),
      context,
    })) as ApplyResult;
    return out;
  }

  /** Whether this message is one the settings ask to read. */
  private wanted(mail: ParsedMail, cfg: GmailConfig): boolean {
    if (mail.labels.some((l) => SKIPPED_LABELS.includes(l))) return false;
    if (mail.labels.includes('SENT') && !mail.labels.includes('INBOX')) return false;
    const tab =
      mail.labels.map((l) => CATEGORY_LABELS[l]).find((c) => c !== undefined) ?? 'primary';
    if (!cfg.categories[tab]) return false;
    const domain = mail.address.split('@')[1] ?? '';
    return !cfg.blocked.some((b) => mail.address === b || domain === b || domain.endsWith(`.${b}`));
  }

  private context(): { zone: string; locale: string; now: string } {
    const own = this.deps.context?.() ?? {
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
    };
    return {
      ...own,
      now: new Date(this.now()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
  }

  private async ask(mail: ParsedMail): Promise<unknown> {
    const api = this.deps.ai();
    if (api === undefined) {
      this.noAccount = true;
      return undefined;
    }
    this.noAccount = false;
    const { zone, locale, now } = this.context();
    const local = new Date(now).toLocaleString('sv-SE', { timeZone: zone }).slice(0, 16);
    const text = captureMessage({
      context: {
        now: local.replace(' ', 'T'),
        today: new Date(now).toLocaleString('en-US', { weekday: 'long', timeZone: zone }),
        zone,
        locale,
        weekStart: 'monday',
      },
      text: forAi(mail),
    });
    try {
      return (await api.aiMail({ text, schema: CAPTURE_JSON_SCHEMA }, new AbortController().signal))
        .data;
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.code === 'AI_QUOTA_EXCEEDED' || e.status === 429) {
          throw new AiStopped(
            'The AI limit for reading mail is used up for today. It continues tomorrow.',
          );
        }
        if (e.status === 401) {
          this.noAccount = true;
          return undefined;
        }
        // An answer the server could not make sense of, or a provider that is down: this
        // message is left for later runs, and nothing else is held up.
        if (e.code === 'AI_BAD_ANSWER') return undefined;
        throw new AiStopped(`The AI could not be reached (${e.message}). It will try again.`);
      }
      throw e;
    }
  }
}
