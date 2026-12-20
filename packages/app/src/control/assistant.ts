/**
 * The assistant in the main process (prompt 09 §2, §5): it holds the conversations, talks to the
 * server, and decides what a tool call may do without a click. Conversations are kept on this device
 * and saved to the account, so the person's other devices have them.
 */
import {
  TOOL_DEFS,
  bulkWarning,
  needsConfirmation,
  parseToolCall,
  runTurn,
  trimHistory,
  type ChatMessage,
  type ToolCall,
  type WriteRequest,
} from '@synqroy/ai';
import type { ApiClient, AiInfo } from '@synqroy/api-client';
import type {
  AssistantEvent,
  AssistantSettings,
  AssistantState,
  Preview,
  Proposal,
  ThreadEntry,
  ThreadView,
} from '../ipc/assistant.js';
import type { IpcResult } from '../ipc/define.js';
import { quietUntil, type SchedulerSettings } from './scheduler.js';
import type { TextStore } from './stores.js';

const MAX_THREADS = 100;
const MAX_ENTRIES = 400;
const TURN_TIMEOUT_MS = 90_000;
const INFO_TTL_MS = 60_000;
/** How often the account is asked for conversations changed elsewhere. */
const PULL_TTL_MS = 10_000;

interface StoredProposal {
  readonly proposal: Proposal;
  readonly requests: readonly WriteRequest[];
  readonly groupId?: string;
}

interface Thread {
  readonly id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  entries: ThreadEntry[];
  proposals: Record<string, StoredProposal>;
  /** What happened to cards since the last message, told to the model with the next one. */
  notes: string[];
  /** For the last few turns: whether the model read text the user did not write. */
  tainted: boolean[];
  pinned?: boolean;
  /** When anything in it last changed; `updatedAt` only moves with a new message. */
  changedAt?: number;
  /** The `changedAt` the account has. */
  synced?: number;
  /** The account it belongs to. */
  owner?: string;
}

interface Saved {
  threads: Thread[];
  settings: AssistantSettings;
  /** The provider whose data notice was accepted. */
  accepted: string | null;
  briefing: { day: string; text: string } | null;
  notifiedDay: string | null;
  /** Deletions the account has not heard of yet. */
  deleted?: Record<string, { at: number; owner: string }>;
}

const DEFAULTS: AssistantSettings = {
  strictness: 'standard',
  briefing: { enabled: true, time: '08:00' },
  insightsOff: [],
  notifyInsights: true,
};

export interface AssistantDeps {
  /** An `xhost.ai` operation in the data process. */
  readonly data: (op: string, args: Record<string, unknown>) => Promise<IpcResult<unknown>>;
  /** Undefined when signed out. */
  readonly api: () =>
    | Pick<
        ApiClient,
        'aiInfo' | 'aiChat' | 'aiTranscribe' | 'chatList' | 'chatGet' | 'chatPut' | 'chatDelete'
      >
    | undefined;
  /** Who is signed in. */
  readonly account: () => string | undefined;
  readonly store: TextStore;
  readonly zone: () => string;
  readonly emit: (event: AssistantEvent) => void;
  readonly notify: (title: string, body: string) => void;
  readonly now?: () => number;
}

class Failed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const messageFor = (error: unknown): string => {
  const code = (error as { code?: string }).code;
  if (code === 'OFFLINE') return 'You seem to be offline, or the server is not running.';
  if (code === 'SESSION_ENDED') return 'Sign in again to use the assistant.';
  if (code === 'AI_QUOTA_EXCEEDED') return 'Today’s AI limit is used up. It resets tomorrow.';
  // Only errors with a code carry words written for people.
  return error instanceof Error && code !== undefined
    ? error.message
    : 'Something went wrong. Try again.';
};

const changed = (thread: Thread): number => thread.changedAt ?? thread.updatedAt;

/** What the account stores of a conversation. */
const shared = (t: Thread): object => ({
  title: t.title,
  pinned: t.pinned === true,
  updatedAt: t.updatedAt,
  messages: t.messages,
  entries: t.entries,
  proposals: t.proposals,
  notes: t.notes,
  tainted: t.tainted,
});

function fromAccount(
  id: string,
  owner: string,
  changedAt: number,
  data: unknown,
): Thread | undefined {
  const d = data as Partial<Thread> | null;
  if (typeof d?.title !== 'string' || !Array.isArray(d.entries) || !Array.isArray(d.messages)) {
    return undefined;
  }
  return {
    id,
    title: d.title,
    pinned: d.pinned === true,
    updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : changedAt,
    messages: d.messages,
    entries: d.entries,
    proposals: d.proposals ?? {},
    notes: d.notes ?? [],
    tainted: d.tainted ?? [],
    changedAt,
    synced: changedAt,
    owner,
  };
}

/** Pinned first, then the latest. */
const order = (a: Thread, b: Thread): number =>
  Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt;

export class AssistantController {
  private saved: Saved = {
    threads: [],
    settings: DEFAULTS,
    accepted: null,
    briefing: null,
    notifiedDay: null,
  };
  private running: { threadId: string; abort: AbortController } | undefined;
  private info: { at: number; value: AiInfo } | undefined;
  private writing: Promise<void> = Promise.resolve();
  private syncing: Promise<void> = Promise.resolve();
  private pulled: { at: number; owner: string } | undefined;
  private readonly ready: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: AssistantDeps) {
    this.now = deps.now ?? Date.now;
    this.ready = this.load();
  }

  private async load(): Promise<void> {
    try {
      const saved = JSON.parse((await this.deps.store.load()) ?? '{}') as Partial<Saved>;
      this.saved = {
        ...this.saved,
        ...saved,
        settings: { ...DEFAULTS, ...saved.settings },
      };
    } catch {
      // No file yet, or a damaged one: start empty.
    }
    // Errors saved by an earlier version showed status codes.
    for (const thread of this.saved.threads) {
      thread.entries = thread.entries.map((e) =>
        e.type === 'error' && e.message.startsWith('The provider answered')
          ? { type: 'error', message: 'The AI could not answer that. Ask again.' }
          : e,
      );
    }
  }

  /** One write at a time. */
  private save(): Promise<void> {
    const text = JSON.stringify(this.saved);
    this.writing = this.writing
      .then(() => this.deps.store.save(text))
      .catch(() => {
        // The chat goes on in memory; the next change tries again.
      });
    return this.writing;
  }

  private touch(thread: Thread): void {
    thread.changedAt = Math.max(this.now(), changed(thread) + 1);
  }

  /** Brings this device and the account together. One run at a time; failures wait for the next. */
  sync(pull = false): Promise<void> {
    this.syncing = this.syncing
      .then(() => this.reconcile(pull))
      .catch(() => {
        // Offline or refused: what is left unsent goes with the next change.
      });
    return this.syncing;
  }

  private async reconcile(pull: boolean): Promise<void> {
    const api = this.deps.api();
    const me = this.deps.account();
    if (api === undefined || me === undefined) return;
    let dirty = false;
    for (const thread of this.saved.threads) {
      if (thread.owner === undefined) {
        thread.owner = me;
        dirty = true;
      }
    }
    const deleted = this.saved.deleted ?? {};
    for (const [id, { at, owner }] of Object.entries(deleted)) {
      if (owner !== me) continue;
      await api.chatDelete(id, at);
      this.saved.deleted = Object.fromEntries(
        Object.entries(this.saved.deleted ?? {}).filter(([k]) => k !== id),
      );
      dirty = true;
    }
    if (pull) {
      const { threads } = await api.chatList();
      for (const remote of threads) {
        if (this.running?.threadId === remote.id || this.saved.deleted?.[remote.id]) continue;
        const local = this.saved.threads.find((t) => t.id === remote.id);
        if (local !== undefined && local.owner !== me) continue;
        if (remote.deleted) {
          if (local !== undefined && changed(local) <= remote.changedAt) {
            this.saved.threads = this.saved.threads.filter((t) => t !== local);
            dirty = true;
          }
          continue;
        }
        if (local !== undefined && remote.changedAt <= changed(local)) continue;
        const got = await api.chatGet(remote.id);
        const thread = fromAccount(remote.id, me, got.changedAt, got.data);
        // Look again: a message may have been sent while this was loading.
        const now = this.saved.threads.find((t) => t.id === remote.id);
        if (thread === undefined || this.running?.threadId === remote.id) continue;
        if (now !== undefined && changed(now) >= changed(thread)) continue;
        this.saved.threads = [thread, ...this.saved.threads.filter((t) => t !== now)];
        dirty = true;
      }
      this.pulled = { at: this.now(), owner: me };
      this.trim();
    }
    let refused: unknown;
    for (const thread of this.saved.threads) {
      if (thread.owner !== me || thread.synced === changed(thread)) continue;
      if (this.running?.threadId === thread.id) continue;
      const at = changed(thread);
      try {
        await api.chatPut(thread.id, at, shared(thread));
      } catch (e) {
        // One refused conversation must not hold back the others.
        refused = e;
        if ((e as { code?: string }).code === 'OFFLINE') break;
        continue;
      }
      thread.synced = at;
      dirty = true;
    }
    if (dirty) await this.save();
    if (refused !== undefined) {
      throw new Failed((refused as { code?: string }).code ?? 'INTERNAL', messageFor(refused));
    }
  }

  /** Syncs because the person asked, and says so when it did not work. */
  async refresh(): Promise<void> {
    await this.ready;
    if (this.deps.account() === undefined) {
      throw new Failed('SIGNED_OUT', 'Sign in to sync your conversations.');
    }
    this.info = undefined;
    const run = this.syncing.then(() => this.reconcile(true));
    this.syncing = run.catch(() => {
      // Reported to whoever asked, below.
    });
    try {
      await run;
    } catch (e) {
      throw new Failed((e as { code?: string }).code ?? 'INTERNAL', messageFor(e));
    }
  }

  private trim(): void {
    this.saved.threads = [...this.saved.threads].sort(order).slice(0, MAX_THREADS);
  }

  /** The conversations of whoever is signed in; signed out, all this device has. */
  private visible(): Thread[] {
    const me = this.deps.account();
    return this.saved.threads.filter(
      (t) => me === undefined || t.owner === undefined || t.owner === me,
    );
  }

  private async op<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const r = await this.deps.data(op, { zone: this.deps.zone(), ...args });
    if (!r.ok) throw new Failed(r.error.code, r.error.message);
    return r.value as T;
  }

  private async serverInfo(): Promise<AiInfo> {
    const api = this.deps.api();
    if (api === undefined) throw new Failed('SIGNED_OUT', 'Sign in to use the assistant.');
    if (this.info === undefined || this.now() - this.info.at > INFO_TTL_MS) {
      this.info = { at: this.now(), value: await api.aiInfo() };
    }
    return this.info.value;
  }

  private today(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.deps.zone() }).format(this.now());
  }

  async state(): Promise<AssistantState> {
    await this.ready;
    let status: AssistantState['status'] = 'ready';
    let info: AiInfo | undefined;
    try {
      info = await this.serverInfo();
      if (info.paused || info.providers.length === 0) status = 'unavailable';
    } catch (e) {
      status =
        (e as { code?: string }).code === 'SIGNED_OUT'
          ? 'signedOut'
          : (e as { code?: string }).code === 'OFFLINE'
            ? 'offline'
            : 'unavailable';
    }
    const provider = info?.providers[0];
    const me = this.deps.account();
    if (
      me !== undefined &&
      status !== 'offline' &&
      (this.pulled?.owner !== me || this.now() - this.pulled.at > PULL_TTL_MS)
    ) {
      await this.sync(true);
    }
    return {
      status,
      provider: provider?.id ?? null,
      voice: info?.voice === true,
      model: provider?.model ?? null,
      quota: info?.quotas.assistant ?? null,
      needsNotice: provider !== undefined && this.saved.accepted !== provider.id,
      threads: this.visible()
        .sort(order)
        .map((t) => ({
          id: t.id,
          title: t.title,
          pinned: t.pinned === true,
          updatedAt: t.updatedAt,
        })),
      settings: this.saved.settings,
      briefing: this.saved.briefing?.day === this.today() ? this.saved.briefing.text : null,
    };
  }

  private find(id: string): Thread {
    const thread = this.visible().find((t) => t.id === id);
    if (thread === undefined) throw new Failed('NOT_FOUND', 'That conversation is gone.');
    return thread;
  }

  async thread(id: string): Promise<ThreadView> {
    await this.ready;
    return { entries: this.find(id).entries, busy: this.running?.threadId === id };
  }

  /** Writes down what was said. Nothing is sent before the data notice was accepted. */
  async transcribe(audio: string, mime: string, live = false): Promise<{ text: string }> {
    await this.ready;
    try {
      const api = this.deps.api();
      if (api === undefined) throw new Failed('SIGNED_OUT', 'Sign in to use voice input.');
      const provider = (await this.serverInfo()).providers[0]?.id ?? null;
      if (this.saved.accepted !== provider) {
        throw new Failed('NOTICE', 'Read the data notice first.');
      }
      return await api.aiTranscribe(audio, mime, live);
    } catch (e) {
      throw new Failed((e as { code?: string }).code ?? 'INTERNAL', messageFor(e));
    }
  }

  async settings(patch: Partial<AssistantSettings> & { acceptNotice?: boolean }): Promise<void> {
    await this.ready;
    const { acceptNotice, ...rest } = patch;
    this.saved.settings = { ...this.saved.settings, ...rest };
    if (acceptNotice === true) {
      this.saved.accepted = (await this.serverInfo()).providers[0]?.id ?? null;
    }
    await this.save();
  }

  async manage(
    action: 'delete' | 'rename' | 'pin' | 'unpin' | 'clear',
    id?: string,
    title?: string,
  ): Promise<void> {
    await this.ready;
    if (action === 'clear') this.remove(this.visible());
    else {
      const thread = this.find(id ?? '');
      if (action === 'delete') this.remove([thread]);
      else {
        if (action === 'rename') thread.title = (title ?? '').trim().slice(0, 80) || thread.title;
        else thread.pinned = action === 'pin';
        this.touch(thread);
      }
    }
    await this.save();
    void this.sync();
  }

  private remove(threads: readonly Thread[]): void {
    const gone = new Set(threads);
    for (const thread of gone) {
      if (this.running?.threadId === thread.id) this.stop();
      if (thread.owner !== undefined) {
        this.saved.deleted = {
          ...this.saved.deleted,
          [thread.id]: { at: Math.max(this.now(), changed(thread) + 1), owner: thread.owner },
        };
      }
    }
    this.saved.threads = this.saved.threads.filter((t) => !gone.has(t));
  }

  stop(): void {
    this.running?.abort.abort();
  }

  /** Starts a turn and returns at once; progress arrives as events. */
  async send(input: {
    threadId: string | null;
    text: string;
    context?: { itemId: string; label: string } | undefined;
  }): Promise<{ threadId: string; done: Promise<void> }> {
    await this.ready;
    if (this.running !== undefined) throw new Failed('BUSY', 'Wait for the answer, or stop it.');
    // Claimed before the first await, so a second send cannot slip in.
    const abort = new AbortController();
    this.running = { threadId: input.threadId ?? '', abort };
    try {
      const api = this.deps.api();
      const info = await this.serverInfo();
      if (api === undefined) throw new Failed('SIGNED_OUT', 'Sign in to use the assistant.');
      if (this.saved.accepted !== (info.providers[0]?.id ?? null)) {
        throw new Failed('NOTICE', 'Read the data notice first.');
      }
      let thread = input.threadId === null ? undefined : this.find(input.threadId);
      if (thread === undefined) {
        thread = {
          id: crypto.randomUUID(),
          title: input.text.replace(/\s+/g, ' ').trim().slice(0, 60),
          updatedAt: this.now(),
          messages: [],
          entries: [],
          proposals: {},
          notes: [],
          tainted: [],
        };
        const me = this.deps.account();
        if (me !== undefined) thread.owner = me;
        this.saved.threads = [thread, ...this.saved.threads];
      }
      this.running = { threadId: thread.id, abort };
      thread.entries.push({
        type: 'user',
        text: input.text,
        ...(input.context === undefined ? {} : { context: input.context.label }),
      });
      thread.updatedAt = this.now();
      this.touch(thread);
      this.trim();
      this.deps.emit({ threadId: thread.id });
      const done = this.turn(thread, api, input, abort);
      return { threadId: thread.id, done };
    } catch (e) {
      this.running = undefined;
      throw e;
    }
  }

  private async turn(
    thread: Thread,
    api: Pick<ApiClient, 'aiChat'>,
    input: { text: string; context?: { itemId: string; label: string } | undefined },
    abort: AbortController,
  ): Promise<void> {
    const timeout = setTimeout(() => {
      abort.abort();
    }, TURN_TIMEOUT_MS);
    // Earlier tool results are still in front of the model, so their taint still counts.
    let tainted = thread.tainted.slice(-3).some(Boolean);
    let taintedNow = false;
    const refs = new Map<string, string>();
    let streamed = '';
    const earlier = new Set(Object.keys(thread.proposals));
    try {
      const context = await this.op<Record<string, unknown>>('context');
      const facts = {
        ...context,
        ...(input.context === undefined ? {} : { lookingAtItem: input.context.itemId }),
        ...(thread.notes.length > 0 ? { sinceYourLastAnswer: thread.notes } : {}),
      };
      thread.notes = [];
      const asked: ChatMessage = {
        role: 'user',
        content: `<context>${JSON.stringify(facts)}</context>\n${input.text}`,
      };
      const history = [...trimHistory(thread.messages), asked];
      thread.messages.push({ role: 'user', content: input.text });
      const turnId = crypto.randomUUID();
      const result = await runTurn(
        {
          model: (messages, withTools, signal) =>
            api.aiChat(
              {
                turnId,
                purpose: 'assistant',
                messages,
                ...(withTools ? { tools: TOOL_DEFS } : {}),
              },
              signal,
            ),
          execute: async (call) => {
            try {
              const run = await this.execute(thread, call, tainted, refs);
              tainted ||= run.tainted;
              taintedNow ||= run.tainted;
              return run.result;
            } catch (e) {
              return { error: { code: (e as Failed).code, hint: messageFor(e) } };
            }
          },
          onText: (delta) => {
            streamed += delta;
            this.deps.emit({ threadId: thread.id, delta });
          },
          now: this.now,
        },
        history,
        abort.signal,
      );
      thread.messages.push(...result.added);
      const text = result.added
        .flatMap((m) => (m.role === 'assistant' && m.content !== '' ? [m.content] : []))
        .join('\n\n');
      const mentioned = [...refs]
        .filter(([, title]) => title.length >= 3 && text.includes(title))
        .slice(0, 8)
        .map(([id, title]) => ({ id, title }));
      if (text !== '' || result.end !== 'answered') {
        thread.entries.push({
          type: 'assistant',
          text,
          ...(result.end === 'answered' ? {} : { note: result.end }),
          ...(mentioned.length > 0 ? { refs: mentioned } : {}),
        });
      }
      // A model can send back nothing at all; silence would look like the app ignored them.
      if (thread.entries.at(-1)?.type === 'user') {
        thread.entries.push({ type: 'error', message: 'No answer came back. Ask again.' });
      }
      this.info = undefined; // the quota moved
    } catch (e) {
      if (streamed !== '') thread.entries.push({ type: 'assistant', text: streamed });
      thread.entries.push({ type: 'error', message: messageFor(e) });
      // The question stays in the model's history, or its next answer would ignore it.
      if (thread.messages.at(-1)?.role === 'user') {
        thread.messages.push({
          role: 'assistant',
          content: failedReply(thread, earlier, streamed),
        });
      }
    } finally {
      clearTimeout(timeout);
      thread.tainted = [...thread.tainted, taintedNow].slice(-3);
      thread.entries = thread.entries.slice(-MAX_ENTRIES);
      thread.messages = thread.messages.slice(-200);
      this.running = undefined;
      this.touch(thread);
      await this.save();
      this.deps.emit({ threadId: thread.id });
      void this.sync();
    }
  }

  private async execute(
    thread: Thread,
    call: ToolCall,
    tainted: boolean,
    refs: Map<string, string>,
  ): Promise<{ result: unknown; tainted: boolean }> {
    const request = parseToolCall(call.name, call.arguments);
    thread.entries.push({ type: 'activity', tool: call.name, args: call.arguments.slice(0, 500) });
    this.deps.emit({ threadId: thread.id });
    if (request.kind === 'invalid') {
      return {
        result: { error: { code: 'VALIDATION_FAILED', hint: request.message } },
        tainted: false,
      };
    }
    if (request.kind === 'read') {
      const outcome = await this.op<{ result: unknown; tainted: boolean }>('tool', {
        name: call.name,
        args: call.arguments,
      });
      collectRefs(outcome.result, refs);
      return outcome;
    }

    const preview = await this.op<Preview>('preview', { requests: request.requests });
    const id = crypto.randomUUID();
    const first = preview.rows.find((r) => r.kind !== 'folder') ?? preview.rows[0];
    const title =
      request.title !== ''
        ? request.title
        : first === undefined
          ? 'Change'
          : `${first.detail}: ${first.title}`.slice(0, 100);
    const warning = bulkWarning(preview.items, preview.deletions);
    const proposal: Proposal = {
      id,
      title,
      preview,
      status: 'pending',
      ...(request.rationale === undefined ? {} : { rationale: request.rationale }),
      ...(warning === undefined ? {} : { warning }),
    };
    thread.proposals[id] = { proposal, requests: request.requests };
    thread.entries.push({ type: 'proposal', proposal });
    const confirm = needsConfirmation({
      requests: request.requests,
      single: request.single,
      tainted,
      strictness: this.saved.settings.strictness,
      createsDirectory: preview.createsDirectory,
    });
    if (!confirm) await this.applyProposal(thread, id);
    this.deps.emit({ threadId: thread.id });
    const applied = thread.proposals[id].proposal.status === 'applied';
    return {
      result: {
        status: applied ? 'applied' : 'pending_confirmation',
        changes: preview.rows.slice(0, 20).map((r) => ({
          kind: r.kind,
          title: { untrusted_text: r.title },
          detail: r.detail,
          ...(r.conflicts.length > 0
            ? { overlaps: { untrusted_text: r.conflicts.join(', ') } }
            : {}),
        })),
        ...(applied ? {} : { note: 'Nothing has changed yet. The user has to apply the card.' }),
      },
      tainted: false,
    };
  }

  /** Puts a card's new state everywhere it is shown. */
  private update(thread: Thread, id: string, patch: Partial<Proposal>, groupId?: string): void {
    const stored = thread.proposals[id];
    if (stored === undefined) return;
    const { error: _, ...rest } = stored.proposal;
    const proposal: Proposal = { ...rest, ...patch };
    const group = groupId ?? stored.groupId;
    thread.proposals[id] = {
      requests: stored.requests,
      proposal,
      ...(group === undefined ? {} : { groupId: group }),
    };
    thread.entries = thread.entries.map((e) =>
      e.type === 'proposal' && e.proposal.id === id ? { type: 'proposal', proposal } : e,
    );
  }

  private async applyProposal(thread: Thread, id: string): Promise<void> {
    const stored = thread.proposals[id];
    if (stored?.proposal.status !== 'pending') return;
    try {
      const done = await this.op<{ groupId: string }>('apply', {
        requests: stored.requests,
        expected: stored.proposal.preview.revisions,
      });
      this.update(thread, id, { status: 'applied' }, done.groupId);
    } catch (e) {
      this.update(thread, id, { error: messageFor(e) });
    }
  }

  async decide(
    threadId: string,
    proposalId: string,
    action: 'apply' | 'discard' | 'undo',
    confirmed = false,
  ): Promise<void> {
    await this.ready;
    const thread = this.find(threadId);
    const stored = thread.proposals[proposalId];
    if (stored === undefined) throw new Failed('NOT_FOUND', 'That suggestion is gone.');
    const { status, title, warning } = stored.proposal;
    if (action === 'apply') {
      if (status !== 'pending') return;
      if (warning !== undefined && !confirmed) {
        throw new Failed('CONFIRMATION_REQUIRED', warning);
      }
      await this.applyProposal(thread, proposalId);
      if (thread.proposals[proposalId]?.proposal.status === 'applied') {
        thread.notes.push(`The user applied "${title}".`);
      }
    } else if (action === 'discard') {
      if (status !== 'pending') return;
      this.update(thread, proposalId, { status: 'discarded' });
      thread.notes.push(`The user discarded "${title}". Nothing changed.`);
    } else {
      if (status !== 'applied') return;
      try {
        await this.op('undo', { groupId: stored.groupId });
        this.update(thread, proposalId, { status: 'undone' });
        thread.notes.push(`The user undid "${title}".`);
      } catch (e) {
        this.update(thread, proposalId, { error: messageFor(e) });
      }
    }
    this.touch(thread);
    await this.save();
    this.deps.emit({ threadId });
    void this.sync();
  }

  /** Called now and then: the morning briefing, and at most one insight notification a day. */
  async tick(): Promise<void> {
    await this.ready;
    const { briefing, insightsOff, notifyInsights } = this.saved.settings;
    const zone = this.deps.zone();
    const now = this.now();
    const all = await this.op<Record<string, unknown>>('quietHours');
    const quiet = all['alerts.quietHours'] as SchedulerSettings['quietHours'] | undefined;
    if (quiet !== undefined && quietUntil(now, zone, quiet) !== null) return;
    const today = this.today();
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(now);
    if (clock < briefing.time) return;
    if (briefing.enabled && this.saved.briefing?.day !== today) {
      const plain = await this.op<string>('briefing');
      this.saved.briefing = { day: today, text: await this.written(plain) };
      this.deps.notify('Your day', this.saved.briefing.text);
      await this.save();
    }
    if (notifyInsights && this.saved.notifiedDay !== today) {
      const found = await this.op<{ severity: string; title: string }[]>('insights', {
        disabled: insightsOff,
      });
      const high = found.filter((i) => i.severity === 'high');
      if (high[0] !== undefined) {
        this.saved.notifiedDay = today;
        this.deps.notify(
          high[0].title,
          high.length > 1 ? `And ${String(high.length - 1)} more in the Assistant tab.` : '',
        );
        await this.save();
      }
    }
  }

  /** The briefing in the model's words, if it can be had; the plain facts otherwise. */
  private async written(plain: string): Promise<string> {
    const api = this.deps.api();
    if (api === undefined || this.saved.accepted === null) return plain;
    try {
      let text = '';
      const messages: ChatMessage[] = [{ role: 'user', content: plain }];
      for await (const e of api.aiChat(
        { turnId: crypto.randomUUID(), purpose: 'briefing', messages },
        AbortSignal.timeout(30_000),
      )) {
        if (e.type === 'text') text += e.text;
      }
      return text.trim() === '' ? plain : text.trim();
    } catch {
      return plain;
    }
  }
}

/** What the model is told it said, when a turn broke off: including cards it had already made. */
function failedReply(thread: Thread, earlier: ReadonlySet<string>, streamed: string): string {
  const made = Object.entries(thread.proposals)
    .filter(([id]) => !earlier.has(id))
    .map(([, p]) => `"${p.proposal.title}" (${p.proposal.status})`);
  return [
    streamed,
    '[This request failed before it finished.]',
    made.length > 0 ? `[Cards already made for it: ${made.join(', ')}.]` : '',
  ]
    .filter((part) => part !== '')
    .join(' ');
}

/** Remembers the titles of items a tool returned, to link them from the answer. */
function collectRefs(value: unknown, refs: Map<string, string>): void {
  if (Array.isArray(value)) {
    for (const v of value) collectRefs(v, refs);
  } else if (typeof value === 'object' && value !== null) {
    const record = value as { id?: unknown; title?: { untrusted_text?: unknown } };
    if (typeof record.id === 'string' && typeof record.title?.untrusted_text === 'string') {
      refs.set(record.id, record.title.untrusted_text);
    }
    for (const v of Object.values(value)) collectRefs(v, refs);
  }
}
