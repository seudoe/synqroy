/**
 * Runs captures from "here is a picture or some text" to items in the calendar (prompt 10 §6–§8).
 * Nothing is added without a click, and nothing here writes to a log.
 */
import { captureMessage } from '@synqroy/ai';
import { CAPTURE_JSON_SCHEMA, Temporal, type IanaZone, type Instant } from '@synqroy/core';
import { ApiError, type ApiClient } from '@synqroy/api-client';
import type { Review } from '@synqroy/app/data/captureData';
import type {
  CaptureSettings,
  CaptureState,
  CardAction,
  CardCommand,
  CardRow,
  CardSection,
  CardView,
  FolderOption,
  ReviewEntry,
} from '@synqroy/app/capture';
import type { IpcResult } from '@synqroy/app/ipc/define';
import type { CaptureQueue, CaptureRequest } from './queue.js';
import type { CaptureStore } from './store.js';

export interface CaptureDeps {
  /** `undefined` while signed out. */
  api(): Pick<ApiClient, 'aiExtract' | 'aiTranscribe'> | undefined;
  data(op: 'review' | 'folders' | 'add' | 'undo', args: unknown): Promise<IpcResult<unknown>>;
  queue: CaptureQueue;
  store: CaptureStore;
  context(): { now: Instant; zone: IanaZone; locale: string; weekStart: string };
  /** The card shows this; no sections means no card. */
  onView(view: CardView): void;
  newId(): string;
  /** How long to wait without hearing from the server. */
  timeoutMs?: number;
  /** How long to wait in all, however often the server says it is still reading. */
  maxMs?: number;
}

type Row = CardRow & { draft?: ReviewEntry['draft']; groupId?: string };

interface Section {
  readonly id: string;
  state: CardSection['state'];
  rows: Row[];
  message?: string;
  actions: CardAction[];
  readonly source: CaptureRequest['source'];
  /** Kept only while it may still be needed again. */
  request?: CaptureRequest;
  queueId?: string;
  abort?: AbortController;
  /** What was said, or why it is missing; shown with the finds. */
  spoken?: string;
}

export interface CommandOutcome {
  /** Closing would throw away this many unanswered finds: ask first. */
  readonly confirm?: number;
  readonly signIn?: boolean;
  readonly recapture?: boolean;
}

const open = (row: Row): boolean => row.status === 'open' && row.invalid === undefined;

export class CaptureController {
  private sections: Section[] = [];
  private folders: readonly FolderOption[] = [];
  private draining = false;

  constructor(private readonly deps: CaptureDeps) {}

  view(): CardView {
    return {
      folders: this.folders,
      sections: this.sections.map((s) => ({
        id: s.id,
        source: s.source,
        state: s.state,
        actions: s.actions,
        rows: s.rows.map(({ draft, groupId: _group, ...row }) => ({
          ...row,
          ...(draft === undefined ? {} : { priority: draft.priority }),
        })),
        ...(s.message === undefined ? {} : { message: s.message }),
      })),
    };
  }

  async state(shortcutTaken: boolean): Promise<CaptureState> {
    const folders = await this.deps.data('folders', {});
    return {
      settings: this.deps.store.settings,
      shortcutTaken,
      history: this.deps.store.history,
      queued: (await this.deps.queue.list()).map(({ id, at, source }) => ({ id, at, source })),
      folders: folders.ok ? (folders.value as FolderOption[]) : [],
    };
  }

  corner(): CaptureSettings['cardCorner'] {
    return this.deps.store.settings.cardCorner;
  }

  update(patch: Partial<CaptureSettings>): void {
    this.deps.store.update(patch);
  }

  clearHistory(): void {
    this.deps.store.clearHistory();
  }

  async discardQueued(id: string): Promise<void> {
    await this.deps.queue.remove(id);
  }

  /** A problem found before anything could be sent. */
  fail(source: CaptureRequest['source'], message: string, actions: CardAction[] = []): void {
    this.sections.unshift({
      id: this.deps.newId(),
      source,
      state: 'error',
      rows: [],
      message,
      actions,
    });
    this.changed();
  }

  /** Returns once the capture has been read, or has failed. */
  async submit(request: CaptureRequest): Promise<boolean> {
    const section: Section = {
      id: this.deps.newId(),
      source: request.source,
      state: 'reading',
      rows: [],
      actions: [],
      request,
    };
    this.sections.unshift(section);
    return await this.read(section);
  }

  /** Reads what was waiting, oldest first, stopping at the first that still cannot be read. */
  async drain(): Promise<void> {
    if (this.draining || this.deps.api() === undefined) return;
    this.draining = true;
    try {
      for (const { id, ...request } of await this.deps.queue.list()) {
        await this.deps.queue.remove(id);
        this.sections = this.sections.filter((s) => s.queueId !== id);
        if (!(await this.submit(request))) break;
      }
    } finally {
      this.draining = false;
    }
  }

  async command(cmd: CardCommand): Promise<CommandOutcome> {
    if (cmd.kind === 'close') {
      const waiting = this.sections.flatMap((s) => s.rows).filter(open).length;
      if (waiting > 0 && cmd.confirmed !== true) return { confirm: waiting };
      for (const s of this.sections) s.abort?.abort();
      this.sections = [];
      this.changed();
      return {};
    }
    const section = this.sections.find((s) => s.id === cmd.section);
    if (section === undefined) return {};
    let outcome: CommandOutcome = {};
    switch (cmd.kind) {
      case 'dismiss':
        section.abort?.abort();
        if (section.queueId !== undefined) await this.deps.queue.remove(section.queueId);
        this.sections = this.sections.filter((s) => s !== section);
        break;
      case 'addAll':
        // Possible duplicates keep their "no" until chosen one by one.
        await this.add(
          section,
          section.rows.filter((r) => open(r) && r.duplicate === undefined),
        );
        break;
      case 'skipAll':
        for (const r of section.rows.filter(open)) this.patch(section, r.id, { status: 'skipped' });
        break;
      case 'action':
        outcome = await this.act(section, cmd.action, cmd.instruction);
        break;
      case 'add':
      case 'skip':
      case 'undo':
      case 'title':
      case 'priority':
      case 'folder': {
        const row = section.rows.find((r) => r.id === cmd.row);
        if (row === undefined) return {};
        if (cmd.kind === 'add' && open(row)) await this.add(section, [row]);
        else if (cmd.kind === 'skip' && open(row)) {
          this.patch(section, row.id, { status: 'skipped' });
        } else if (cmd.kind === 'undo' && row.groupId !== undefined) {
          await this.undo(section, row.groupId);
        } else if (cmd.kind === 'title' && open(row)) {
          const title = cmd.value.trim().slice(0, 200);
          if (title !== '' && row.draft !== undefined) {
            this.patch(section, row.id, { title, draft: { ...row.draft, title } });
          }
        } else if (cmd.kind === 'priority' && open(row) && row.draft !== undefined) {
          this.patch(section, row.id, { draft: { ...row.draft, priority: cmd.value } });
        } else if (cmd.kind === 'folder' && open(row)) {
          if (cmd.value === '+create') this.patch(section, row.id, { createChosen: true });
          else this.patch(section, row.id, { directoryId: cmd.value, createChosen: false });
        }
      }
    }
    this.changed();
    return outcome;
  }

  private async act(
    section: Section,
    action: CardAction,
    instruction: string | undefined,
  ): Promise<CommandOutcome> {
    if (action === 'signIn') return { signIn: true };
    if (action === 'recapture') {
      this.sections = this.sections.filter((s) => s !== section);
      return { recapture: true };
    }
    const request = section.request;
    if (request === undefined) return {};
    if (action === 'keep') {
      const id = await this.deps.queue.add(request);
      if (id !== undefined) section.queueId = id;
      section.message =
        id === undefined
          ? 'This capture could not be saved on this device.'
          : 'Saved on this device for up to 24 hours.';
      section.actions = [];
      return {};
    }
    // "retry" and "instruct" read the same capture again.
    if (section.queueId !== undefined) await this.deps.queue.remove(section.queueId);
    delete section.queueId;
    section.request =
      instruction === undefined || instruction.trim() === ''
        ? request
        : { ...request, instruction: instruction.trim().slice(0, 500) };
    void this.read(section);
    return {};
  }

  private async read(section: Section): Promise<boolean> {
    let request = section.request;
    if (request === undefined) return false;
    const api = this.deps.api();
    section.state = 'reading';
    section.rows = [];
    section.actions = [];
    delete section.message;
    this.changed();
    if (api === undefined) {
      await this.hold(section, 'Sign in to read captures. AI runs on Synqroy’s server.', [
        'signIn',
      ]);
      this.record(section, 'signed-out');
      return false;
    }
    const abort = new AbortController();
    section.abort = abort;
    let late = false;
    const giveUp = (): void => {
      late = true;
      abort.abort();
    };
    let timer = setTimeout(giveUp, this.deps.timeoutMs ?? 60_000);
    const longest = setTimeout(giveUp, this.deps.maxMs ?? 300_000);
    const stillWorking = (): void => {
      if (abort.signal.aborted || !this.sections.includes(section)) return;
      clearTimeout(timer);
      timer = setTimeout(giveUp, this.deps.timeoutMs ?? 60_000);
      const message = 'Still reading it. This one is taking longer than usual.';
      if (section.message === message) return;
      section.message = message;
      this.changed();
    };
    if (request.said !== undefined) section.spoken = `You said: “${request.said}”`;
    const context = this.deps.context();
    const local = Temporal.Instant.from(context.now).toZonedDateTimeISO(context.zone);
    try {
      // Waited for only when there is speech, so that a cancel straight away still finds the reading.
      if (request.audio !== undefined) {
        request = await this.writeDown(section, request, api, abort.signal);
        if (!this.sections.includes(section)) return false;
      }
      const body = {
        schema: CAPTURE_JSON_SCHEMA,
        text: captureMessage({
          context: {
            now: local.toString({ smallestUnit: 'minute', timeZoneName: 'never' }),
            today: local.toLocaleString('en-US', { weekday: 'long' }),
            zone: context.zone,
            locale: context.locale,
            weekStart: context.weekStart,
          },
          ...(request.instruction === undefined ? {} : { instruction: request.instruction }),
          ...(request.text === undefined ? {} : { text: request.text }),
        }),
        ...(request.image === undefined ? {} : { image: request.image }),
      };
      let result: Review = { kind: 'unreadable' };
      // One more try when the model answers with something that is not the shape asked for.
      for (let attempt = 0; attempt < 2 && result.kind === 'unreadable'; attempt++) {
        try {
          const answer = await api.aiExtract(body, abort.signal, stillWorking);
          const reviewed = await this.deps.data('review', {
            data: answer.data,
            ...context,
            defaultDirectoryId: this.deps.store.settings.defaultDirectoryId,
          });
          if (!reviewed.ok) throw new Error(reviewed.error.message);
          result = reviewed.value as Review;
        } catch (e) {
          if (!(e instanceof ApiError && e.code === 'AI_BAD_ANSWER')) throw e;
        }
      }
      if (!this.sections.includes(section)) return true;
      delete section.message;
      this.show(section, result);
      return true;
    } catch (e) {
      if (!this.sections.includes(section)) return false;
      await this.explain(section, e, late);
      return false;
    } finally {
      clearTimeout(timer);
      clearTimeout(longest);
      delete section.abort;
    }
  }

  /**
   * Turns speech into part of the instruction, once: a retry does not send the sound again. A
   * connection or sign-in problem is thrown, so the sound waits with the picture.
   */
  private async writeDown(
    section: Section,
    request: CaptureRequest,
    api: Pick<ApiClient, 'aiTranscribe'>,
    signal: AbortSignal,
  ): Promise<CaptureRequest> {
    const { audio, ...rest } = request;
    if (audio === undefined) return request;
    let words = '';
    try {
      words = (
        await Promise.race([
          api.aiTranscribe(audio, 'audio/webm'),
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => {
              reject(new ApiError(0, 'OFFLINE', 'Gave up waiting.'));
            });
          }),
        ])
      ).text.trim();
      if (words !== '') section.spoken = `You said: “${words}”`;
    } catch (e) {
      const waits =
        signal.aborted ||
        (e instanceof ApiError &&
          (e.code === 'OFFLINE' || e.code === 'SESSION_ENDED' || e.status === 401));
      if (waits) throw e;
      section.spoken = 'What you said could not be written down, so it was left out.';
    }
    const instruction = [rest.instruction, words]
      .filter((x) => x !== undefined && x !== '')
      .join('. ')
      .slice(0, 500);
    const written = instruction === '' ? rest : { ...rest, instruction };
    section.request = written;
    return written;
  }

  private show(section: Section, result: Review): void {
    const again: CardAction[] =
      section.source === 'screen' ? ['instruct', 'recapture'] : ['instruct'];
    if (result.kind === 'unreadable') {
      section.state = 'error';
      section.message = 'Couldn’t read events from this capture.';
      section.actions = ['retry', ...again];
    } else if (result.entries.length === 0) {
      section.state = 'nothing';
      if (result.reason !== undefined) section.message = result.reason;
      section.actions = again;
    } else {
      section.state = 'results';
      section.rows = result.entries.map((e) => ({
        ...e,
        id: this.deps.newId(),
        status: 'open',
        // A folder that was asked for and does not exist yet is made when the entry is added.
        createChosen: e.createPath !== undefined,
      }));
      this.folders = result.folders;
      // The picture has been read; it is not kept.
      delete section.request;
    }
    if (section.spoken !== undefined) {
      section.message = [section.spoken, section.message].filter(Boolean).join(' ');
    }
    this.record(section, result.kind === 'unreadable' ? 'unreadable' : section.state);
    this.changed();
  }

  private async explain(section: Section, e: unknown, late: boolean): Promise<void> {
    const code = e instanceof ApiError ? e.code : '';
    section.state = 'error';
    if (late) {
      section.message = 'Reading took too long.';
      section.actions = ['retry'];
    } else if (code === 'OFFLINE') {
      await this.hold(
        section,
        'You’re offline. This capture is saved on this device and will be read when you’re back online.',
        ['retry'],
      );
    } else if (code === 'SESSION_ENDED' || (e instanceof ApiError && e.status === 401)) {
      await this.hold(section, 'Sign in to read captures. AI runs on Synqroy’s server.', [
        'signIn',
      ]);
    } else if (code === 'AI_QUOTA_EXCEEDED') {
      const context = this.deps.context();
      const reset = Temporal.Instant.from(context.now)
        .toZonedDateTimeISO('UTC')
        .startOfDay()
        .add({ days: 1 })
        .withTimeZone(context.zone);
      section.message = `You’ve used today’s captures. Resets at ${reset
        .toPlainTime()
        .toString({ smallestUnit: 'minute' })}.`;
      section.actions = ['keep'];
    } else if (code === 'AI_CAPABILITY_UNAVAILABLE') {
      section.message =
        'Screenshot reading isn’t available with the current AI setup. Try “Capture from text”.';
    } else if (e instanceof ApiError && (e.status >= 500 || e.status === 429)) {
      await this.hold(section, 'Capture reading is temporarily unavailable.', ['retry']);
    } else {
      section.message = 'This capture could not be read.';
      section.actions = ['retry'];
    }
    this.record(section, late ? 'timeout' : code === '' ? 'failed' : code.toLowerCase());
    this.changed();
  }

  /** Keeps the capture for later and says why it is waiting. */
  private async hold(section: Section, message: string, actions: CardAction[]): Promise<void> {
    section.state = 'error';
    section.actions = actions;
    const id =
      section.request === undefined ? undefined : await this.deps.queue.add(section.request);
    if (id !== undefined) section.queueId = id;
    section.message =
      id === undefined ? `${message} It could not be saved, so keep this card open.` : message;
    this.changed();
  }

  private async add(section: Section, rows: Row[]): Promise<void> {
    const chosen = rows.flatMap((row) =>
      row.draft === undefined
        ? []
        : [
            {
              row,
              entry: {
                draft: row.draft,
                directoryId: row.directoryId,
                ...(row.createChosen && row.createPath !== undefined
                  ? { createPath: row.createPath }
                  : {}),
              },
            },
          ],
    );
    if (chosen.length === 0) return;
    // Marked first, so a second click while this one runs adds nothing.
    for (const { row } of chosen) this.patch(section, row.id, { status: 'added' });
    const result = await this.deps.data('add', { entries: chosen.map((c) => c.entry) });
    for (const { row } of chosen) {
      this.patch(
        section,
        row.id,
        result.ok
          ? { groupId: (result.value as { groupId: string }).groupId }
          : { status: 'open', error: result.error.message },
      );
    }
    this.record(section, 'results');
  }

  private async undo(section: Section, groupId: string): Promise<void> {
    const result = await this.deps.data('undo', { groupId });
    for (const row of section.rows.filter((r) => r.groupId === groupId)) {
      this.patch(
        section,
        row.id,
        result.ok ? { status: 'undone' } : { error: result.error.message },
      );
    }
    this.record(section, 'results');
  }

  private patch(section: Section, id: string, patch: Partial<Row>): void {
    section.rows = section.rows.map((r) => (r.id === id ? { ...r, ...patch } : r));
  }

  private record(section: Section, outcome: string): void {
    this.deps.store.record(section.id, {
      at: this.deps.context().now,
      source: section.source,
      found: section.rows.length,
      added: section.rows.filter((r) => r.status === 'added').length,
      outcome,
    });
  }

  private changed(): void {
    this.deps.onView(this.view());
  }
}
