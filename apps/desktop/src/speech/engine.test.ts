import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpeechEngine, tidy, type Child } from './engine.js';
import { downloadModel, modelPresent, type Model } from './model.js';

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'synqroy-speech-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const model: Model = {
  id: 'm',
  base: 'https://models.invalid/m/',
  files: [
    { name: 'a.bin', size: 5, sha256: sha('hello') },
    { name: 'tokens.txt', size: 3, sha256: sha('abc') },
  ],
};
const serve = (bodies: Record<string, string>): typeof fetch =>
  ((url: URL) => {
    const body = bodies[url.pathname.split('/').pop() ?? ''];
    return Promise.resolve(
      body === undefined ? new Response('', { status: 404 }) : new Response(body),
    );
  }) as unknown as typeof fetch;

describe('speech model download', () => {
  it('keeps files that match and reports progress', async () => {
    const root = temp();
    const seen: number[] = [];
    await downloadModel(
      root,
      serve({ 'a.bin': 'hello', 'tokens.txt': 'abc' }),
      (p) => seen.push(p),
      model,
    );
    expect(await modelPresent(root, model)).toBe(true);
    expect(seen.at(-1)).toBe(100);
  });

  it('throws away a file that does not match', async () => {
    const root = temp();
    await expect(
      downloadModel(root, serve({ 'a.bin': 'HELLO', 'tokens.txt': 'abc' }), () => undefined, model),
    ).rejects.toThrow('did not match');
    expect(await modelPresent(root, model)).toBe(false);
  });

  it('fails when the file is not there', async () => {
    await expect(downloadModel(temp(), serve({}), () => undefined, model)).rejects.toThrow('404');
  });
});

describe('writing like a sentence', () => {
  it('lowercases, capitalises and fixes I', () => {
    expect(tidy('  ADD GYM  AT SEVEN ')).toBe('Add gym at seven');
    expect(tidy("I'M SURE I CAN")).toBe("I'm sure I can");
    expect(tidy('')).toBe('');
  });
});

function fakeChild() {
  const heard: Record<string, unknown>[] = [];
  let onMessage: (m: unknown) => void = () => undefined;
  let onExit: () => void = () => undefined;
  const child: Child = {
    postMessage: (m) => {
      const msg = m as { type: string; seq?: number };
      heard.push(msg);
      if (msg.type === 'init')
        queueMicrotask(() => {
          onMessage({ type: 'ready' });
        });
      if (msg.type === 'audio')
        queueMicrotask(() => {
          onMessage({ type: 'text', seq: msg.seq, text: 'ADD GYM' });
        });
      if (msg.type === 'close' && msg.seq !== undefined)
        queueMicrotask(() => {
          onMessage({ type: 'text', seq: msg.seq, text: 'ADD GYM AT SEVEN' });
        });
    },
    on: (event: string, cb: never) => {
      if (event === 'message') onMessage = cb;
      else onExit = cb;
    },
    kill: () => {
      onExit();
      return true;
    },
  };
  return { child, heard };
}

describe('speech engine', () => {
  const onDisk = (): string => {
    const root = temp();
    mkdirSync(join(root, 'zipformer-en-2023-06-26'), { recursive: true });
    return root;
  };

  it('is unsupported where there is no add-on, and missing until downloaded', async () => {
    const off = new SpeechEngine({
      root: temp(),
      fork: () => fakeChild().child,
      fetch,
      supported: false,
    });
    expect(await off.status(true)).toEqual({ state: 'unsupported' });
    const missing = new SpeechEngine({
      root: onDisk(),
      fork: () => fakeChild().child,
      fetch: serve({}),
      supported: true,
    });
    expect((await missing.status(false)).state).toBe('missing');
    expect(await missing.open()).toBeNull();
    expect((await missing.status(true)).state).toBe('downloading');
    await vi.waitFor(async () => {
      expect((await missing.status(false)).state).toBe('failed');
    });
  });

  it('writes down what is said and lets go when idle', async () => {
    const root = temp();
    const dir = join(root, 'zipformer-en-2023-06-26');
    mkdirSync(dir, { recursive: true });
    const { MODEL } = await import('./model.js');
    for (const f of MODEL.files) writeFileSync(join(dir, f.name), Buffer.alloc(f.size));
    const { child, heard } = fakeChild();
    const engine = new SpeechEngine({
      root,
      fork: () => child,
      fetch,
      supported: true,
      keepMs: 10,
    });
    expect((await engine.status(false)).state).toBe('ready');
    const id = await engine.open();
    expect(id).not.toBeNull();
    const pcm = Buffer.from(new Int16Array([0, 16384, -16384]).buffer).toString('base64');
    expect(await engine.feed(id ?? '', pcm)).toBe('Add gym');
    expect(await engine.close(id ?? '', true)).toBe('Add gym at seven');
    expect(heard.map((m) => m.type)).toEqual(['init', 'open', 'audio', 'close']);
    expect(await engine.close(id ?? '', true)).toBe('');
    await vi.waitFor(() => {
      expect(heard.length).toBeGreaterThan(0);
    });
  });
});
