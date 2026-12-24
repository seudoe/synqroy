import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    /** 0 when the server could not be reached. */
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const Tokens = z.object({
  accessToken: z.string(),
  expiresIn: z.number(),
  refreshToken: z.string(),
  userId: z.string(),
  deviceId: z.string(),
});
export type Tokens = z.infer<typeof Tokens>;

const Account = z.object({
  userId: z.string(),
  email: z.string(),
  storage: z.object({ usedBytes: z.number(), quotaBytes: z.number() }),
});
export type AccountInfo = z.infer<typeof Account>;

const Device = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  createdAt: z.number(),
  lastSeenAt: z.number(),
});
export type Device = z.infer<typeof Device>;

const AiAnswer = z.object({ text: z.string(), data: z.unknown().optional() });
export type AiAnswer = z.infer<typeof AiAnswer>;

const AiInfo = z.object({
  providers: z.array(
    z.object({ id: z.string(), model: z.string(), vision: z.boolean().default(false) }),
  ),
  paused: z.boolean(),
  /** Whether the server can turn speech into text. */
  voice: z.boolean().optional(),
  quotas: z.object({ assistant: z.object({ limit: z.number(), remaining: z.number() }) }),
});
export type AiInfo = z.infer<typeof AiInfo>;

const AiEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_call'),
    call: z.object({ id: z.string(), name: z.string(), arguments: z.string() }),
  }),
  z.object({ type: z.literal('usage'), inputTokens: z.number(), outputTokens: z.number() }),
  z.object({
    type: z.literal('done'),
    reason: z.enum(['stop', 'tool_calls', 'length', 'filtered']),
  }),
]);
export type AiEvent = z.infer<typeof AiEvent>;

export interface AiChatBody {
  readonly turnId: string;
  readonly purpose: 'assistant' | 'briefing' | 'internal';
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
}

const Listing = z.object({
  id: z.string(),
  name: z.string(),
  publisher: z.string(),
  description: z.string(),
  version: z.string(),
  categories: z.array(z.string()),
  installs: z.number(),
  rating: z.number().nullable(),
  reviews: z.number(),
  updatedAt: z.number(),
  /** What the listed version needs of the app; absent from servers that do not say. */
  engines: z.object({ synqroy: z.string(), api: z.string() }).optional().catch(undefined),
});
export type MarketListing = z.infer<typeof Listing>;

const MarketDetail = Listing.extend({
  sha256: z.string(),
  signature: z.string(),
  /** As published; read it with the protocol's manifest schema before trusting its shape. */
  manifest: z.unknown().optional(),
  size: z.number().optional(),
  publishedAt: z.number().optional(),
  readme: z.string(),
  changelog: z.string(),
  versions: z.array(z.string()),
  own: z.boolean(),
  reviewList: z.array(
    z.object({
      author: z.string(),
      stars: z.number(),
      text: z.string(),
      updatedAt: z.number(),
      mine: z.boolean(),
    }),
  ),
});
export type MarketDetail = z.infer<typeof MarketDetail>;

const MarketUpdate = z.object({
  id: z.string(),
  revoked: z.string().nullable(),
  latest: z.object({ version: z.string(), sha256: z.string(), signature: z.string() }).nullable(),
});
export type MarketUpdate = z.infer<typeof MarketUpdate>;

const Relayed = z.object({
  status: z.number(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

const ExtractLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('working') }),
  z.object({ type: z.literal('result'), text: z.string(), data: z.unknown().optional() }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
]);

/** The answer at the end of a stream of JSON lines; `onWorking` hears the lines before it. */
async function extractLines(
  body: ReadableStream<Uint8Array>,
  onWorking: () => void,
): Promise<AiAnswer> {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const line = ExtractLine.parse(JSON.parse(text));
        if (line.type === 'working') onWorking();
        else if (line.type === 'error') throw new ApiError(503, line.code, line.message);
        else return { text: line.text, data: line.data };
      }
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e instanceof SyntaxError || e instanceof z.ZodError) {
      throw new ApiError(502, 'AI_BAD_ANSWER', 'The server sent something unexpected.');
    }
  }
  throw new ApiError(0, 'OFFLINE', 'The connection ended mid-answer.');
}

/** The `event:` / `data:` blocks of a server-sent event stream. */
async function* serverEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true }).replaceAll('\r', '');
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const lines = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const field = (name: string): string =>
        lines
          .filter((l) => l.startsWith(`${name}:`))
          .map((l) => l.slice(name.length + 1).trimStart())
          .join('\n');
      yield { event: field('event'), data: field('data') };
    }
  }
}

const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const anything = z.looseObject({});

export interface ClientOptions {
  readonly baseUrl: string;
  /** A current access token, or undefined when signed out. */
  readonly token: () => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Says in a few words why a request never got an answer, so a person can tell the causes apart. */
function why(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'TimeoutError') return 'no answer in time';
    if (e.name === 'AbortError') return 'stopped';
    const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
    if (typeof cause?.code === 'string') return cause.code;
    if (typeof cause?.message === 'string') return cause.message;
    return e.message;
  }
  return 'unknown';
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- ApiClient is derived from this
export function createApiClient(options: ClientOptions) {
  const send = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, '');

  async function request(
    method: string,
    path: string,
    body: unknown,
    signedIn: boolean,
    signal?: AbortSignal,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (signedIn) {
      const token = await options.token();
      if (token === undefined) throw new ApiError(401, 'SESSION_ENDED', 'Sign in again.');
      headers.authorization = `Bearer ${token}`;
    }
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers,
        signal: signal ?? AbortSignal.timeout(options.timeoutMs ?? 30_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new ApiError(0, 'OFFLINE', `The server could not be reached (${why(e)}).`);
    }
    if (response.ok) return response;
    const parsed = ErrorBody.safeParse(await response.json().catch(() => undefined));
    throw parsed.success
      ? new ApiError(response.status, parsed.data.error.code, parsed.data.error.message)
      : new ApiError(response.status, 'INTERNAL', 'The server answered with an error.');
  }

  async function json<T>(
    schema: z.ZodType<T>,
    method: string,
    path: string,
    body?: unknown,
    signedIn = true,
  ): Promise<T> {
    const response = await request(method, path, body, signedIn);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new ApiError(response.status, 'BAD_ANSWER', 'The server sent something unexpected.');
    }
    return parsed.data;
  }

  const done = async (method: string, path: string, body?: unknown): Promise<void> => {
    await json(anything, method, path, body);
  };

  /**
   * Reads text or an image into the given shape. With `onWorking`, the server is asked to say so
   * every few seconds while a slow model is still reading.
   */
  const read = async (
    path: string,
    body: { text: string; image?: string; schema: unknown },
    signal: AbortSignal,
    onWorking?: () => void,
  ): Promise<AiAnswer> => {
    const response = await request(
      'POST',
      path,
      body,
      true,
      signal,
      onWorking === undefined ? {} : { accept: 'application/x-ndjson' },
    );
    if (
      onWorking !== undefined &&
      response.body !== null &&
      response.headers.get('content-type')?.includes('application/x-ndjson') === true
    ) {
      return await extractLines(response.body, onWorking);
    }
    const parsed = AiAnswer.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new ApiError(502, 'AI_BAD_ANSWER', 'The server sent something unexpected.');
    }
    return parsed.data;
  };

  const extensionPath = (id: string): string => `/v1/market/extensions/${encodeURIComponent(id)}`;

  return {
    /** Which server this is, for things remembered per server. */
    baseUrl: base,
    /** The saved arrangement of tabs; `layout` is null until one was saved. */
    layoutGet: () => json(z.object({ rev: z.number(), layout: z.unknown() }), 'GET', '/v1/layout'),
    layoutPut: (layout: unknown) =>
      json(z.object({ rev: z.number() }), 'PUT', '/v1/layout', { layout }),
    marketKey: () => json(z.object({ publicKey: z.string() }), 'GET', '/v1/market/key'),
    marketSearch: (query: { q: string; category: string; sort: string }) =>
      json(
        z.object({ extensions: z.array(Listing), categories: z.array(z.string()) }),
        'GET',
        `/v1/market/extensions?${new URLSearchParams(query).toString()}`,
      ),
    marketDetail: (id: string) => json(MarketDetail, 'GET', extensionPath(id)),
    marketPackage: async (id: string, version: string): Promise<Uint8Array> => {
      const path = `${extensionPath(id)}/${encodeURIComponent(version)}/package`;
      return new Uint8Array(await (await request('GET', path, undefined, true)).arrayBuffer());
    },
    marketInstalled: (id: string) => done('POST', `${extensionPath(id)}/installed`),
    marketReview: (id: string, stars: number, text: string) =>
      done('PUT', `${extensionPath(id)}/review`, { stars, text }),
    marketRemoveReview: (id: string) => done('DELETE', `${extensionPath(id)}/review`),
    marketUpdates: async (installed: readonly { id: string; sha256: string }[]) =>
      (
        await json(z.object({ updates: z.array(MarketUpdate) }), 'POST', '/v1/market/updates', {
          installed,
        })
      ).updates,
    /** An address the server reads once for everyone. */
    marketShared: (extensionId: string, url: string) =>
      json(Relayed, 'POST', '/v1/market/shared', { extensionId, url }),

    authorizeUrl(query: {
      challenge: string;
      state: string;
      redirectUri: string;
      deviceName: string;
      platform: string;
    }): string {
      const q = new URLSearchParams({
        code_challenge: query.challenge,
        state: query.state,
        redirect_uri: query.redirectUri,
        device_name: query.deviceName,
        platform: query.platform,
      });
      return `${base}/v1/desktop/authorize?${q.toString()}`;
    },
    exchange: (body: { code: string; codeVerifier: string; redirectUri: string }) =>
      json(Tokens.extend({ email: z.string() }), 'POST', '/v1/desktop/token', body, false),
    refresh: (refreshToken: string) =>
      json(Tokens, 'POST', '/v1/auth/refresh', { refreshToken }, false),
    signOut: () => done('POST', '/v1/auth/signout'),

    account: () => json(Account, 'GET', '/v1/account'),
    exportAccount: async (): Promise<string> =>
      (await request('GET', '/v1/account/export', undefined, true)).text(),
    deleteAccount: (confirmEmail: string) => done('DELETE', '/v1/account', { confirmEmail }),
    devices: () =>
      json(z.object({ current: z.string(), devices: z.array(Device) }), 'GET', '/v1/devices'),
    renameDevice: (id: string, name: string) =>
      done('PATCH', `/v1/devices/${encodeURIComponent(id)}`, { name }),
    removeDevice: (id: string, wipe: boolean) =>
      done('DELETE', `/v1/devices/${encodeURIComponent(id)}?wipe=${String(wipe)}`),

    /** Deletes what the account has synced; every device then starts again from the server. */
    resetData: (): Promise<void> => done('POST', '/v1/sync/reset'),

    /** The sync answers are typed by the caller (`@synqroy/sync`), which validates entities. */
    push: async (ops: readonly unknown[]): Promise<unknown[]> =>
      (await json(z.object({ results: z.array(z.unknown()) }), 'POST', '/v1/sync/push', { ops }))
        .results,
    pull: (cursor: number): Promise<unknown> =>
      json(
        z.looseObject({
          changes: z.array(z.unknown()),
          conflicts: z.array(z.unknown()),
          nextCursor: z.number(),
          hasMore: z.boolean(),
        }),
        'GET',
        `/v1/sync/pull?cursor=${String(cursor)}`,
      ),
    /** Calls `onChange` whenever another device wrote something; ends when the stream does. */
    async events(onChange: () => void, signal: AbortSignal): Promise<void> {
      const response = await request('GET', '/v1/sync/events', undefined, true, signal);
      if (response.body === null) return;
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      let buffer = '';
      for (;;) {
        const { done: ended, value } = (await reader.read()) as {
          done: boolean;
          value?: Uint8Array;
        };
        if (ended) return;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        if (lines.some((l) => l.trim() === 'event: changed')) onChange();
      }
    },

    saveInstallation: (
      id: string,
      data: {
        version: string;
        name: string;
        enabled: boolean;
        capabilities: readonly string[];
        origins?: readonly string[];
        manageOwnItems?: boolean;
      },
    ) => done('PUT', `/v1/installations/${encodeURIComponent(id)}`, data),
    removeInstallation: (id: string) =>
      done('DELETE', `/v1/installations/${encodeURIComponent(id)}`),
    installations: () =>
      json(
        z.object({
          installations: z.array(
            z.object({
              id: z.string(),
              data: z.looseObject({ name: z.string(), version: z.string() }),
            }),
          ),
        }),
        'GET',
        '/v1/installations',
      ),
    lease: (extensionId: string, jobId: string, intervalSec: number) =>
      json(z.object({ granted: z.boolean() }), 'POST', '/v1/jobs/lease', {
        extensionId,
        jobId,
        intervalSec,
      }),
    /** Saved assistant conversations; a deleted one is listed until it ages out. */
    chatList: () =>
      json(
        z.object({
          threads: z.array(
            z.object({ id: z.string(), changedAt: z.number(), deleted: z.boolean() }),
          ),
        }),
        'GET',
        '/v1/assistant/threads',
      ),
    chatGet: (id: string) =>
      json(
        z.object({ changedAt: z.number(), data: z.unknown() }),
        'GET',
        `/v1/assistant/threads/${encodeURIComponent(id)}`,
      ),
    chatPut: (id: string, changedAt: number, data: object) =>
      json(
        z.object({ saved: z.boolean() }),
        'PUT',
        `/v1/assistant/threads/${encodeURIComponent(id)}`,
        {
          changedAt,
          data,
        },
      ),
    chatDelete: (id: string, at: number) =>
      json(
        z.object({ deleted: z.boolean() }),
        'DELETE',
        `/v1/assistant/threads/${encodeURIComponent(id)}?at=${String(at)}`,
      ),
    aiInfo: () => json(AiInfo, 'GET', '/v1/ai/info'),
    aiTranscribe: (audio: string, mime: string, live = false) =>
      json(z.object({ text: z.string() }), 'POST', '/v1/ai/transcribe', {
        audio,
        mime,
        ...(live ? { live } : {}),
      }),
    /** One model call, streamed. Throws `ApiError` before or during the answer. */
    aiChat: async function* (body: AiChatBody, signal: AbortSignal): AsyncGenerator<AiEvent> {
      const response = await request('POST', '/v1/ai/chat', body, true, signal);
      if (response.body === null) throw new ApiError(0, 'BAD_ANSWER', 'The server sent nothing.');
      let finished = false;
      for await (const { event, data } of serverEvents(response.body)) {
        let value: unknown;
        try {
          value = JSON.parse(data);
        } catch {
          continue;
        }
        if (event === 'error') {
          const e = z.object({ code: z.string(), message: z.string() }).safeParse(value);
          throw new ApiError(
            503,
            e.success ? e.data.code : 'AI_UNAVAILABLE',
            e.success ? e.data.message : 'The AI could not answer.',
          );
        }
        const parsed = AiEvent.safeParse(value);
        if (!parsed.success) continue;
        finished ||= parsed.data.type === 'done';
        yield parsed.data;
      }
      if (!finished) throw new ApiError(0, 'OFFLINE', 'The connection ended mid-answer.');
    },
    /** One request made by the server for an extension in the web app. Bodies are base64. */
    extFetch: async (
      body: { url: string; method: string; headers: Record<string, string>; body?: string },
      signal: AbortSignal,
    ): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
      const response = await request('POST', '/v1/ext/fetch', body, true, signal);
      const parsed = z
        .object({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string() })
        .safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) {
        throw new ApiError(502, 'BAD_ANSWER', 'The server sent something unexpected.');
      }
      return parsed.data;
    },
    /**
     * Reads text or an image into the given shape. With `onWorking`, the server is asked to say
     * so every few seconds while a slow model is still reading.
     */
    aiExtract: (
      body: { text: string; image?: string; schema: unknown },
      signal: AbortSignal,
      onWorking?: () => void,
    ): Promise<AiAnswer> => read('/v1/ai/extract', body, signal, onWorking),
    /** Reads one email into the same shape, with an allowance of its own. */
    aiMail: (
      body: { text: string; schema: unknown },
      signal: AbortSignal,
      onWorking?: () => void,
    ): Promise<AiAnswer> => read('/v1/ai/mail', body, signal, onWorking),
    aiComplete: (body: { extensionId: string; prompt: string; schema?: unknown }) =>
      json(AiAnswer, 'POST', '/v1/ai/complete', body),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
