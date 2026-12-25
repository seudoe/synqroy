/**
 * `ctx.api`: a typed face on the RPC. Nothing here has any power of its own; the host checks every
 * call against what the user allowed.
 */
import type { Capability } from '@synqroy/protocol';
import { emitter, type Disposable, type Event } from './emitter.js';
import { SynqroyError } from './errors.js';
import type { Call, CallOptions } from './rpc.js';
import type {
  Directory,
  Instant,
  ItemInput,
  ItemPatch,
  ProjectedItem,
  ProvidedEvent,
  ProvidedResult,
  QueryOptions,
  Session,
  Temporal,
  UpsertEntry,
  UpsertResult,
} from './types.js';

export interface FetchInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  /** A string or bytes are sent as they are; a plain object is sent as JSON. Up to 750 KB. */
  body?: string | ArrayBuffer | ArrayBufferView | object;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  /** A connection from `api.auth`; the app attaches the token, you never see it. */
  auth?: string;
}

export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /** The final address after redirects. */
  readonly url: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type MessageLevel = 'info' | 'warning' | 'error';

export interface KeyValueStore {
  get<V = unknown>(key: string): Promise<V | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /**
   * Every value at once, or those whose key starts with `prefix`: one call instead of one per key.
   * Needs extension API 1.2: use an `engines.api` of `^1.2.0`.
   */
  entries<V = unknown>(prefix?: string): Promise<Record<string, V>>;
  clear(): Promise<void>;
}

/**
 * Data you look after for the person. It belongs to their account, not to this computer: it comes
 * to every device they sign in on and survives signing out. Keep what they would miss (what they
 * joined, what they marked), one small value per key, and keep caches in `storage.local`.
 */
export interface SyncedStore extends KeyValueStore {
  /** Fires when this changed somewhere else: another device, or the person signing in. */
  onDidChange: Event<undefined>;
}

/** Events the runtime feeds from the host. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the event list IS the type
export function createEvents(onError: (e: unknown) => void) {
  return {
    items: emitter<{ cursor: number }>(onError),
    permissions: emitter<{ capabilities: Capability[] }>(onError),
    settings: emitter<{ key: string; value: unknown }>(onError),
    storage: emitter<undefined>(onError),
    sessions: emitter<{ provider: string }>(onError),
    suspend: emitter<undefined>(onError),
    resume: emitter<undefined>(onError),
    deactivate: emitter<undefined>(onError),
  };
}
export type Events = ReturnType<typeof createEvents>;

type JobHandler = (job: { id: string; signal: AbortSignal }) => unknown;

export interface Handlers {
  readonly commands: Map<string, (...args: unknown[]) => unknown>;
  readonly jobs: Map<string, JobHandler>;
  readonly views: Map<string, (message: unknown) => unknown>;
}

const register = <V>(map: Map<string, V>, key: string, value: V): Disposable => {
  map.set(key, value);
  return {
    dispose: () => {
      if (map.get(key) === value) map.delete(key);
    },
  };
};

/** Splits a list to stay inside the host's limits for one message. */
export function chunks<V>(entries: readonly V[], max = 500, maxChars = 600_000): V[][] {
  const out: V[][] = [];
  let part: V[] = [];
  let size = 0;
  for (const e of entries) {
    const n = JSON.stringify(e).length;
    if (part.length > 0 && (part.length >= max || size + n > maxChars)) {
      out.push(part);
      part = [];
      size = 0;
    }
    part.push(e);
    size += n;
  }
  if (part.length > 0) out.push(part);
  return out;
}

/** Readable errors for JavaScript users, before anything is sent. */
function needs(method: string, input: unknown): void {
  const i = input as Partial<ItemInput> | null | undefined;
  if (typeof i?.title !== 'string' || i.title.trim() === '') {
    throw new SynqroyError('VALIDATION_FAILED', `${method}: 'title' is required.`);
  }
  if (typeof i.temporal !== 'object') {
    throw new SynqroyError(
      'VALIDATION_FAILED',
      `${method}: 'temporal' is required — use time.moment(), time.interval() or time.allDay().`,
    );
  }
}

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  // In pieces: one call cannot take a very large argument list.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function encodeBody(body: FetchInit['body']): { body?: string; bodyEncoding?: 'base64' } {
  if (body === undefined) return {};
  if (typeof body === 'string') return { body };
  if (body instanceof ArrayBuffer) {
    return { body: toBase64(new Uint8Array(body)), bodyEncoding: 'base64' };
  }
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { body: toBase64(bytes), bodyEncoding: 'base64' };
  }
  return { body: JSON.stringify(body) };
}

interface WireResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: 'utf8' | 'base64';
  url: string;
}

function toResponse(r: WireResponse): FetchResponse {
  const text = (): string =>
    r.bodyEncoding === 'utf8' ? r.body : new TextDecoder().decode(fromBase64(r.body));
  return {
    status: r.status,
    ok: r.status >= 200 && r.status < 300,
    headers: new Headers(r.headers),
    url: r.url,
    text: () => Promise.resolve(text()),
    json: () =>
      new Promise((resolve) => {
        resolve(JSON.parse(text()) as unknown);
      }),
    arrayBuffer: () => {
      const raw =
        r.bodyEncoding === 'base64' ? fromBase64(r.body) : new TextEncoder().encode(r.body);
      return Promise.resolve(raw.slice().buffer);
    },
  };
}

let progressCount = 0;

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- SynqroyApi is derived from this, so docs and code cannot drift
export function createApi(call: Call, events: Events, handlers: Handlers) {
  const run = async <R>(method: string, params?: object, options?: CallOptions): Promise<R> =>
    (await call(method, params, options)) as R;
  const done = async (method: string, params?: object): Promise<void> => {
    await call(method, params);
  };
  const log =
    (level: 'debug' | 'info' | 'warn' | 'error') =>
    (message: string): void => {
      call(`log.${level}`, { message: message.slice(0, 2000) }).catch(() => undefined);
    };
  const storage = (scope: 'local' | 'synced'): KeyValueStore => ({
    get: <V>(key: string) => run<V | null>(`storage.${scope}.get`, { key }),
    set: (key, value) => done(`storage.${scope}.set`, { key, value }),
    delete: (key) => done(`storage.${scope}.delete`, { key }),
    keys: () => run<string[]>(`storage.${scope}.keys`),
    entries: <V>(prefix?: string) =>
      run<Record<string, V>>(`storage.${scope}.entries`, prefix === undefined ? {} : { prefix }),
    clear: () => done(`storage.${scope}.clear`),
  });

  return {
    items: {
      /** @throws `NOT_FOUND`, also for items you may not see. */
      get: (id: string) => run<ProjectedItem>('items.get', { id }),
      /** One page; pass `nextCursor` back for the next. */
      query: (options: QueryOptions = {}) =>
        run<{ items: ProjectedItem[]; nextCursor: string | null }>('items.query', options),
      /** Requires `items.create`. */
      create: async (input: ItemInput) => {
        needs('items.create', input);
        return run<ProjectedItem>('items.create', input);
      },
      /** Changes only the fields you pass. @throws `REVISION_CONFLICT` with `expectedRevision`. */
      update: (id: string, patch: ItemPatch, options: { expectedRevision?: number } = {}) =>
        run<ProjectedItem>('items.update', { id, patch, ...options }),
      /** Creates or updates by your own id; safe to repeat. */
      upsert: async (externalId: string, item: ItemInput) => {
        needs('items.upsert', item);
        return run<unknown>('items.upsert', { externalId, item });
      },
      /**
       * Many upserts. Large lists are sent in parts and the results joined, so a failure can
       * leave earlier parts applied. `atomic` is all-or-nothing, for one part (500 entries).
       */
      upsertMany: async (
        entries: readonly UpsertEntry[],
        options: { atomic?: boolean } = {},
      ): Promise<UpsertResult> => {
        for (const e of entries) needs('items.upsertMany', e);
        const parts = chunks(entries);
        if (options.atomic === true && parts.length > 1) {
          throw new SynqroyError(
            'PAYLOAD_TOO_LARGE',
            'An atomic upsertMany takes up to 500 entries and 600 KB.',
          );
        }
        const total: UpsertResult = { created: [], updated: [], unchanged: [], failed: [] };
        let offset = 0;
        for (const part of parts) {
          const r = await run<UpsertResult>('items.upsertMany', {
            items: part.map(({ externalId, ...item }) => ({ externalId, item })),
            ...options,
          });
          total.created.push(...r.created);
          total.updated.push(...r.updated);
          total.unchanged.push(...r.unchanged);
          total.failed.push(...r.failed.map((f) => ({ ...f, index: f.index + offset })));
          offset += part.length;
        }
        return total;
      },
      delete: (ids: string[]) => run<{ deleted: number }>('items.delete', { ids }),
      restore: (ids: string[]) => run<{ restored: number }>('items.restore', { ids }),
      move: (ids: string[], directoryId: string | null) =>
        run<{ moved: number }>('items.move', { ids, directoryId }),
      /** What changed after `cursor` (start at 0), limited to what you may see. */
      changesSince: (cursor: number) =>
        run<{ items: ProjectedItem[]; removed: string[]; cursor: number; more: boolean }>(
          'items.changesSince',
          { cursor },
        ),
      /** A hint that something changed: read it with `changesSince`. */
      onDidChange: events.items.event,
    },
    provided: {
      /**
       * Makes `collection` contain exactly these events: new ones appear, changed ones update,
       * missing ones disappear. They stay on the person's device, only you can edit them, and
       * they go when your extension is uninstalled. Requires `items.provide`.
       *
       * Send the whole set each time (up to 2000 events, 1 MB). If your fetch failed, don't call
       * this and the previous events stay. An empty list is ignored unless you pass `allowEmpty`.
       * `place` (or `place` on an event) names one of the places in your manifest's
       * `contributes.places`: the events go wherever the person has set that place to, which starts
       * as its default path inside your extension's own folder. Prefer it to `folder`: the person
       * can rename and move the folder in Settings and you never make a second one. Needs
       * `engines.api` of `^1.1.0`.
       *
       * `folder` puts them in a folder of that name inside your extension's own. A folder takes the
       * colour of your extension's own unless you also pass `folderColor: 'auto'`: then a folder
       * made by this call gets a colour that looks as different as it can from every colour in the
       * person's calendar. The colour is chosen once, when the folder is made; the person can change
       * it, and it is never changed for them.
       *
       * What the person puts in the Trash stays there. The result's `trashed` says how many
       * are there, so you can offer to put them back; do so, and only after they ask, by calling
       * again with `bringBack: true`. They return to their folder, made again if it was deleted.
       */
      set: async (
        collection: string,
        events: readonly ProvidedEvent[],
        options: {
          allowEmpty?: boolean;
          folder?: string;
          folderColor?: 'auto';
          place?: string;
          bringBack?: boolean;
        } = {},
      ): Promise<ProvidedResult> => {
        const given: unknown = events;
        if (!Array.isArray(given)) {
          throw new SynqroyError('VALIDATION_FAILED', "provided.set: 'events' must be an array.");
        }
        for (const e of events) {
          needs('provided.set', e);
          if (typeof e.id !== 'string' || e.id === '') {
            throw new SynqroyError(
              'VALIDATION_FAILED',
              "provided.set: every event needs an 'id' that stays the same between runs.",
            );
          }
        }
        return run<ProvidedResult>('provided.set', { collection, events, ...options });
      },
    },
    occurrences: {
      /** Repeating items expanded inside a window of at most a year. */
      query: (options: { start: Instant; end: Instant; directoryIds?: string[]; limit?: number }) =>
        run<{ occurrences: { item: ProjectedItem; series?: unknown }[]; truncated: boolean }>(
          'occurrences.query',
          options,
        ),
    },
    recurrence: {
      skipOccurrence: (seriesId: string, recurrenceId: string) =>
        done('recurrence.skipOccurrence', { seriesId, recurrenceId }),
      overrideOccurrence: (seriesId: string, recurrenceId: string, changes: ItemPatch) =>
        done('recurrence.overrideOccurrence', { seriesId, recurrenceId, changes }),
    },
    directories: {
      list: async () => (await run<{ directories: Directory[] }>('directories.list')).directories,
      get: (id: string) => run<Directory>('directories.get', { id }),
      create: (name: string, parentId?: string | null) =>
        run<Directory>('directories.create', {
          name,
          ...(parentId === undefined ? {} : { parentId }),
        }),
      rename: (id: string, name: string) => done('directories.rename', { id, name }),
      move: (id: string, parentId: string | null) => done('directories.move', { id, parentId }),
    },
    availability: {
      /** Busy times only, no titles. */
      query: (start: Instant, end: Instant) =>
        run<{ busy: { id: string; temporal: Temporal }[] }>('availability.query', { start, end }),
      findFreeSlots: (options: { start: Instant; end: Instant; minutes: number; limit?: number }) =>
        run<{ slots: { start: Instant; end: Instant }[] }>('availability.findFreeSlots', options),
    },
    alerts: {
      /** Only the alerts your extension created. */
      list: (itemId: string) => run<Record<string, unknown>[]>('alerts.list', { itemId }),
      set: (itemId: string, alerts: Record<string, unknown>[]) =>
        run<unknown>('alerts.set', { itemId, alerts }),
    },
    notifications: {
      show: (n: { title: string; body?: string; itemId?: string }) => done('notifications.show', n),
      schedule: (n: { key: string; at: Instant; title: string; body?: string }) =>
        done('notifications.schedule', n),
      cancel: (key: string) => done('notifications.cancel', { key }),
      list: () => run<{ key: string; at: Instant; title: string }[]>('notifications.list'),
    },
    storage: {
      local: storage('local'),
      synced: { ...storage('synced'), onDidChange: events.storage.event } satisfies SyncedStore,
    },
    secrets: {
      get: (key: string) => run<string | null>('secrets.get', { key }),
      set: (key: string, value: string) => done('secrets.set', { key, value }),
      delete: (key: string) => done('secrets.delete', { key }),
    },
    network: {
      /** Only the addresses your manifest lists and the user approved. */
      fetch: async (url: string, init: FetchInit = {}): Promise<FetchResponse> => {
        const { signal, body, headers = {}, ...rest } = init;
        const encoded = encodeBody(body);
        const json = typeof body === 'object' && encoded.bodyEncoding === undefined;
        const params = {
          url,
          ...rest,
          headers: json ? { 'content-type': 'application/json', ...headers } : headers,
          ...encoded,
        };
        return toResponse(await run<WireResponse>('network.fetch', params, { signal }));
      },
    },
    auth: {
      /** Shows the app's consent screen, then signs in with the provider from your manifest. */
      connect: async (provider: string, scopes?: string[]) => {
        const session = await run<Session>('auth.connect', {
          provider,
          ...(scopes === undefined ? {} : { scopes }),
        });
        await events.sessions.fire({ provider });
        return session;
      },
      getSession: (provider: string) => run<Session | null>('auth.getSession', { provider }),
      listSessions: () => run<Session[]>('auth.listSessions'),
      disconnect: async (provider: string) => {
        await done('auth.disconnect', { provider });
        await events.sessions.fire({ provider });
      },
      /** Fires after a `connect` or `disconnect` made by this extension. */
      onDidChangeSessions: events.sessions.event,
    },
    commands: {
      /** Handles a command your manifest declares. */
      register: (id: string, handler: (...args: unknown[]) => unknown): Disposable => {
        const registration = register(handlers.commands, id, handler);
        call('commands.register', { id }).catch((e: unknown) => {
          log('warn')(`commands.register(${id}): ${String(e)}`);
        });
        return registration;
      },
      /** Runs one of your own commands. */
      execute: (id: string, ...args: unknown[]) => done('commands.execute', { id, args }),
    },
    views: {
      postMessage: (viewId: string, message: unknown) =>
        done('views.postMessage', { viewId, message }),
      setBadge: (viewId: string, count: number | null) => done('views.setBadge', { viewId, count }),
      setTitle: (viewId: string, title: string) => done('views.setTitle', { viewId, title }),
      reveal: (viewId: string) => done('views.reveal', { viewId }),
      onDidReceiveMessage: (viewId: string, handler: (message: unknown) => unknown) =>
        register(handlers.views, viewId, handler),
    },
    statusBar: {
      update: (id: string, item: { text?: string; tooltip?: string; icon?: string }) =>
        done('statusBar.update', { id, ...item }),
      hide: (id: string) => done('statusBar.hide', { id }),
    },
    window: {
      showMessage: (message: string, level: MessageLevel = 'info') =>
        done('window.showMessage', { level, message }),
      /** The chosen id, or `null` if the user closed it. */
      /** Shows a line in the status bar while `task` runs. It goes away however the task ends. */
      withProgress: async <T>(
        title: string,
        task: (report: (step: { message?: string; percent?: number }) => void) => Promise<T>,
      ): Promise<T> => {
        const progressId = `p${String(++progressCount)}`;
        const send = (more: object): Promise<void> =>
          done('window.progress', { progressId, title, ...more }).catch((e: unknown) => {
            // Showing progress must never break the work itself.
            log('warn')(`window.progress: ${String(e)}`);
          });
        await send({});
        try {
          return await task((step) => void send(step));
        } finally {
          await send({ done: true });
        }
      },
      showQuickPick: (
        items: { id: string; label: string; description?: string }[],
        options: { title?: string; signal?: AbortSignal } = {},
      ) =>
        run<string | null>(
          'window.showQuickPick',
          { items, ...(options.title === undefined ? {} : { title: options.title }) },
          { signal: options.signal },
        ),
      showInputBox: (options: { prompt: string; value?: string; password?: boolean }) =>
        run<string | null>('window.showInputBox', options),
      /**
       * Opens an `https` address in the person's browser. It must be on a site listed in
       * `network.origins` of your manifest, and you need the `network` capability.
       */
      openExternal: (url: string) => done('window.openExternal', { url }),
    },
    settings: {
      get: <V = unknown>(key: string) => run<V>('settings.get', { key }),
      getAll: () => run<Record<string, unknown>>('settings.getAll'),
      update: (key: string, value: unknown) => done('settings.update', { key, value }),
      onDidChange: events.settings.event,
    },
    permissions: {
      check: async (capability: Capability) =>
        (await run<{ granted: boolean }>('permissions.check', { capability })).granted,
      /** Asks the user for a permission your manifest lists as optional. */
      request: async (capability: Capability, reason?: string) =>
        (
          await run<{ granted: boolean }>('permissions.request', {
            capability,
            ...(reason === undefined ? {} : { reason }),
          })
        ).granted,
      onDidChange: events.permissions.event,
    },
    scheduler: {
      /** `every` is at least `PT15M`. Jobs declared in the manifest need no registration. */
      register: (job: {
        id: string;
        every: string;
        requires?: 'network' | 'none';
        runOn?: 'ac' | 'any';
      }) => done('scheduler.register', job),
      cancel: (id: string) => done('scheduler.cancel', { id }),
      list: () => run<{ id: string; every: string }[]>('scheduler.list'),
      onJob: (id: string, handler: JobHandler) => register(handlers.jobs, id, handler),
    },
    lifecycle: {
      onSuspend: events.suspend.event,
      onResume: events.resume.event,
      onWillDeactivate: events.deactivate.event,
    },
    log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    environment: { get: () => run<Record<string, unknown>>('environment.get') },
    /** Answered by the user's Synqroy account; fails when signed out or over the daily limit. */
    ai: {
      complete: (prompt: string, schema?: Record<string, unknown>) =>
        run<unknown>('ai.complete', { prompt, ...(schema === undefined ? {} : { schema }) }),
      extract: (text: string, schema: Record<string, unknown>) =>
        run<unknown>('ai.extract', { text, schema }),
    },
  };
}

/** Everything under `ctx.api`. */
export type SynqroyApi = ReturnType<typeof createApi>;
