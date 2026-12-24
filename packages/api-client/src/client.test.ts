import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from './client.js';

const reply = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

function client(answer: (url: string, init: RequestInit) => Response, token?: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:8787/',
    token: () => Promise.resolve(token),
    fetch: (url, init = {}) => {
      calls.push({ url: url as string, init });
      return Promise.resolve(answer(url as string, init));
    },
  });
  return { api, calls };
}

describe('api client', () => {
  it('sends the token and builds the path', async () => {
    const { api, calls } = client(() => reply({ removed: true }), 'abc');
    await api.removeDevice('a/b', true);
    expect(calls[0]?.url).toBe('http://127.0.0.1:8787/v1/devices/a%2Fb?wipe=true');
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Bearer abc' });
  });

  it('turns server errors, silence and nonsense into ApiError', async () => {
    const refused = client(() => reply({ error: { code: 'NOPE', message: 'No.' } }, 403), 't');
    await expect(refused.api.account()).rejects.toMatchObject({ status: 403, code: 'NOPE' });
    const broken = client(() => new Response('<html>', { status: 502 }), 't');
    await expect(broken.api.account()).rejects.toMatchObject({ code: 'INTERNAL' });
    const odd = client(() => reply({ hello: 1 }), 't');
    await expect(odd.api.account()).rejects.toMatchObject({ code: 'BAD_ANSWER' });
    const offline = client(() => {
      throw new Error('down');
    }, 't');
    await expect(offline.api.account()).rejects.toMatchObject({ status: 0, code: 'OFFLINE' });
    await expect(offline.api.account()).rejects.toThrow('could not be reached (down)');
    const refusedHost = client(() => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }, 't');
    await expect(refusedHost.api.account()).rejects.toThrow('(ECONNREFUSED)');
    const slow = client(() => {
      throw new DOMException('timed out', 'TimeoutError');
    }, 't');
    await expect(slow.api.account()).rejects.toThrow('(no answer in time)');
    await expect(client(() => reply({})).api.devices()).rejects.toBeInstanceOf(ApiError);
  });

  it('reports only change events from the stream', async () => {
    const { api } = client(
      () => new Response('event: ready\n\nevent: changed\ndata: 1\n\nevent: ping\n\n'),
      't',
    );
    const onChange = vi.fn();
    await api.events(onChange, new AbortController().signal);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('calls every route with a well-formed request', async () => {
    const body = {
      accessToken: 'a',
      expiresIn: 900,
      refreshToken: 'r',
      userId: 'u',
      deviceId: 'd',
      email: 'e@example.com',
      current: 'd',
      devices: [],
      results: [],
      changes: [],
      conflicts: [],
      nextCursor: 0,
      hasMore: false,
      installations: [],
      granted: true,
      text: 'hi',
    };
    const { api, calls } = client(() => reply(body), 't');
    expect(
      api.authorizeUrl({
        challenge: 'c',
        state: 's',
        redirectUri: 'r',
        deviceName: 'n',
        platform: 'p',
      }),
    ).toContain('code_challenge=c');
    await api.exchange({ code: 'c', codeVerifier: 'v', redirectUri: 'r' });
    await api.refresh('r');
    await api.signOut();
    await api.exportAccount();
    await api.deleteAccount('e@example.com');
    await api.devices();
    await api.renameDevice('d', 'n');
    expect(await api.push([])).toEqual([]);
    await api.pull(4);
    await api.saveInstallation('a.b', { version: '1', name: 'n', enabled: true, capabilities: [] });
    await api.removeInstallation('a.b');
    await api.installations();
    expect(await api.lease('a.b', 'job', 60)).toEqual({ granted: true });
    expect(await api.aiComplete({ extensionId: 'a.b', prompt: 'p' })).toEqual({ text: 'hi' });
    expect(calls).toHaveLength(14);
    // Signing in must not require a token.
    expect(calls[0]?.init.headers).not.toHaveProperty('authorization');
  });
});

describe('the AI stream', () => {
  const sse = (...chunks: string[]): Response =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  const body = { turnId: 't', purpose: 'assistant' as const, messages: [] };
  const read = async (response: () => Response): Promise<string[]> => {
    const { api } = client(response, 'token');
    const seen: string[] = [];
    for await (const e of api.aiChat(body, new AbortController().signal)) seen.push(e.type);
    return seen;
  };

  it('puts events back together across chunk boundaries', async () => {
    const types = await read(() =>
      sse(
        'event: text\r\ndata: {"type":"text",',
        '"text":"hi"}\r\n\r\nevent: x\ndata: not json\n\n',
        'event: done\ndata: {"type":"done","reason":"stop"}\n\n',
      ),
    );
    expect(types).toEqual(['text', 'done']);
  });

  it('turns an error event and a cut-off answer into errors', async () => {
    await expect(
      read(() => sse('event: error\ndata: {"code":"AI_UNAVAILABLE","message":"Down."}\n\n')),
    ).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', message: 'Down.' });
    await expect(read(() => sse('event: error\ndata: {}\n\n'))).rejects.toMatchObject({
      code: 'AI_UNAVAILABLE',
    });
    await expect(
      read(() => sse('event: text\ndata: {"type":"text","text":"a"}\n\n')),
    ).rejects.toMatchObject({ code: 'OFFLINE' });
    await expect(read(() => new Response(null))).rejects.toMatchObject({ code: 'BAD_ANSWER' });
  });

  it('reads what the server offers', async () => {
    const info = {
      providers: [],
      paused: false,
      quotas: { assistant: { limit: 1, remaining: 1 } },
    };
    const { api } = client(() => Response.json(info), 'token');
    await expect(api.aiInfo()).resolves.toMatchObject({ paused: false });
  });

  it('reads text or an image into a shape', async () => {
    const signal = new AbortController().signal;
    const good = client(() => Response.json({ text: '{}', data: { candidates: [] } }), 'token');
    await expect(good.api.aiExtract({ text: 'x', schema: {} }, signal)).resolves.toMatchObject({
      data: { candidates: [] },
    });
    const bad = client(() => Response.json({ nope: 1 }), 'token');
    await expect(bad.api.aiExtract({ text: 'x', schema: {} }, signal)).rejects.toMatchObject({
      code: 'AI_BAD_ANSWER',
    });
  });

  it('hears that a slow reading is still going', async () => {
    const signal = new AbortController().signal;
    const lines = (...values: object[]) =>
      client(
        () =>
          new Response(values.map((v) => `${JSON.stringify(v)}\n`).join(''), {
            headers: { 'content-type': 'application/x-ndjson' },
          }),
        'token',
      ).api;
    let heard = 0;
    const on = (): void => {
      heard++;
    };
    const read = (...values: object[]) =>
      lines(...values).aiExtract({ text: 'x', schema: {} }, signal, on);
    await expect(
      read({ type: 'working' }, { type: 'working' }, { type: 'result', text: '{}', data: 1 }),
    ).resolves.toEqual({ text: '{}', data: 1 });
    expect(heard).toBe(2);
    await expect(
      read({ type: 'error', code: 'AI_UNAVAILABLE', message: 'no' }),
    ).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    await expect(read({ type: 'working' })).rejects.toMatchObject({ code: 'OFFLINE' });
    await expect(read({ nope: 1 })).rejects.toMatchObject({ code: 'AI_BAD_ANSWER' });
  });

  it('sends speech to be written down', async () => {
    const { api, calls } = client(() => reply({ text: 'hi' }), 'token');
    await expect(api.aiTranscribe('AAAA', 'audio/webm')).resolves.toEqual({ text: 'hi' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:8787/v1/ai/transcribe');
  });

  it('saves, lists and deletes conversations', async () => {
    const { api, calls } = client((url, init) => {
      if (url.endsWith('/assistant/threads')) return reply({ threads: [] });
      if (init.method === 'PUT') return reply({ saved: true });
      if (init.method === 'DELETE') return reply({ deleted: true });
      return reply({ changedAt: 2, data: { title: 'A' } });
    }, 'token');
    await expect(api.chatList()).resolves.toEqual({ threads: [] });
    await expect(api.chatPut('a/b', 2, { title: 'A' })).resolves.toEqual({ saved: true });
    await expect(api.chatGet('a/b')).resolves.toMatchObject({ changedAt: 2 });
    await expect(api.chatDelete('a/b', 3)).resolves.toEqual({ deleted: true });
    expect(calls[1]?.url).toBe('http://127.0.0.1:8787/v1/assistant/threads/a%2Fb');
    expect(calls[3]?.url).toContain('a%2Fb?at=3');
  });
});
