import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, type ApiClient } from '@synqroy/api-client';
import type { IanaZone, Instant } from '@synqroy/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CardSection, ReviewEntry } from '@synqroy/app/capture';
import { CaptureController, type CaptureDeps } from './controller.js';
import { looksBlank, prepareImage, toPixels, type Picture } from './image.js';
import { CaptureQueue, MAX_QUEUED, type Cipher } from './queue.js';
import { CaptureStore } from './store.js';

const NOW = '2026-12-09T09:00:00Z' as Instant;
let dir: string;
let clock: number;
beforeEach(() => {
  clock = Date.parse(NOW);
  dir = mkdtempSync(join(tmpdir(), 'synqroy-cap-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A picture whose "PNG" is just its pixels, so tests can look at them. */
function picture(width: number, height: number, bitmap: Buffer, png?: number): Picture {
  return {
    getSize: () => ({ width, height }),
    crop: (r) => {
      const out = Buffer.alloc(r.width * r.height * 4);
      for (let y = 0; y < r.height; y++) {
        const from = ((r.y + y) * width + r.x) * 4;
        bitmap.copy(out, y * r.width * 4, from, from + r.width * 4);
      }
      return picture(r.width, r.height, out, png);
    },
    resize: (o) => picture(o.width, o.height, Buffer.alloc(o.width * o.height * 4, 7), png),
    toBitmap: () => bitmap,
    toPNG: () => (png === undefined ? bitmap : Buffer.alloc(png)),
    toJPEG: () => Buffer.from([0xff, 0xd8]),
  };
}
const noisy = (width: number, height: number): Buffer =>
  Buffer.from(Array.from({ length: width * height * 4 }, (_, i) => (i * 37) % 251));
const from = (b: Buffer, s: { width: number; height: number }): Picture =>
  picture(s.width, s.height, b);
const whole = { x: 0, y: 0, width: 1, height: 1 };

describe('cutting and redacting', () => {
  it.each([1, 1.25, 1.5, 2])('maps an on-screen box to pixels at scale %s', (scale) => {
    const size = { width: 1536 * scale, height: 864 * scale };
    const box = { x: 100 / 1536, y: 50 / 864, width: 300 / 1536, height: 200 / 864 };
    const r = toPixels(box, size);
    expect(r.x).toBe(Math.floor(100 * scale));
    expect(r.y).toBe(Math.floor(50 * scale));
    expect(r.x + r.width).toBe(Math.ceil(400 * scale));
    expect(r.y + r.height).toBe(Math.ceil(250 * scale));
  });

  it('never leaves the picture', () => {
    expect(toPixels({ x: -1, y: 0.5, width: 5, height: 5 }, { width: 10, height: 10 })).toEqual({
      x: 0,
      y: 5,
      width: 10,
      height: 5,
    });
  });

  it('burns redactions into the pixels that are sent', () => {
    const made = prepareImage(
      picture(100, 100, noisy(100, 100)),
      { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
      [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
      from,
    );
    if (!made.ok) throw new Error(made.reason);
    const pixels = Buffer.from(made.dataUrl.split(',')[1] ?? '', 'base64');
    const at = (x: number, y: number): number[] => [
      ...pixels.subarray((y * 50 + x) * 4, (y * 50 + x) * 4 + 3),
    ];
    // The box covers 10..30 of the picture, which is 0..10 of the cut.
    expect(at(0, 0)).toEqual([0, 0, 0]);
    expect(at(9, 9)).toEqual([0, 0, 0]);
    expect(at(10, 10)).not.toEqual([0, 0, 0]);
  });

  it('refuses a sliver or a flat area, and shrinks or recompresses a large one', () => {
    const source = picture(100, 100, noisy(100, 100));
    expect(prepareImage(source, { x: 0, y: 0, width: 0.1, height: 1 }, [], from)).toEqual({
      ok: false,
      reason: 'small',
    });
    const black = picture(100, 100, Buffer.alloc(40_000));
    expect(prepareImage(black, whole, [], from)).toEqual({ ok: false, reason: 'blank' });
    expect(looksBlank(noisy(10, 10))).toBe(false);

    const sizes: unknown[] = [];
    const record = (png: number) => (b: Buffer, s: { width: number; height: number }) => {
      const made = picture(s.width, s.height, b, png);
      return {
        ...made,
        resize: (o: { width: number; height: number; quality: 'best' }) => {
          sizes.push(o);
          return made.resize(o);
        },
      };
    };
    const wide = picture(4096, 100, noisy(4096, 100));
    expect(prepareImage(wide, whole, [], record(10))).toMatchObject({ ok: true });
    expect(sizes).toEqual([{ width: 2048, height: 50, quality: 'best' }]);
    const heavy = prepareImage(source, whole, [], record(5_000_000));
    expect(heavy).toMatchObject({ dataUrl: expect.stringMatching(/^data:image\/jpeg/) as string });
  });
});

const cipher: Cipher = {
  available: () => Promise.resolve(true),
  encrypt: (s) => Promise.resolve(Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a))),
  decrypt: (b) => Promise.resolve(Buffer.from(b.map((x) => x ^ 0x5a)).toString()),
};
let ids = 0;
const newId = (): string => `id${String(++ids)}`;
const makeQueue = (with_ = cipher): CaptureQueue =>
  new CaptureQueue(join(dir, 'q'), with_, () => clock, newId);

describe('the waiting queue', () => {
  const image = `data:image/png;base64,${Buffer.from('\x89PNG secret words').toString('base64')}`;

  it('keeps captures encrypted, oldest first, for a day', async () => {
    const queue = makeQueue();
    await queue.add({ source: 'screen', image, at: '2026-12-09T08:00:00Z' });
    await queue.add({ source: 'text', text: 'private', at: '2026-12-09T07:00:00Z' });
    const raw = readdirSync(join(dir, 'q')).map((f) => readFileSync(join(dir, 'q', f), 'latin1'));
    expect(raw.join()).not.toMatch(/PNG|private|base64/);
    expect((await queue.list()).map((r) => r.source)).toEqual(['text', 'screen']);
    clock += 23.5 * 3_600_000;
    expect(await queue.list()).toHaveLength(0);
    expect(readdirSync(join(dir, 'q'))).toHaveLength(0);
  });

  it('holds at most twenty, drops unreadable files and needs encryption', async () => {
    const queue = makeQueue();
    for (let i = 0; i < MAX_QUEUED; i++) await queue.add({ source: 'text', at: NOW });
    expect(await queue.add({ source: 'text', at: NOW })).toBeUndefined();
    writeFileSync(join(dir, 'q', 'broken.bin'), 'nonsense');
    expect(await queue.list()).toHaveLength(MAX_QUEUED);
    const none = makeQueue({ ...cipher, available: () => Promise.resolve(false) });
    expect(await none.add({ source: 'text', at: NOW })).toBeUndefined();
  });
});

const entry = (title: string, extra: Partial<ReviewEntry> = {}): ReviewEntry => ({
  title,
  type: 'event',
  when: 'Sun 20 Dec',
  notes: [],
  directoryId: null,
  draft: {
    title,
    semanticType: 'event',
    temporal: {
      shape: 'calendar_period',
      startDate: '2026-12-20' as never,
      endDate: '2026-12-21' as never,
      granularity: 'day',
    },
    priority: 2,
    availability: 'busy',
  },
  ...extra,
});

interface Rig {
  controller: CaptureController;
  calls: { op: string; args: unknown }[];
  sent: { text: string; image?: string }[];
  answers: ((onWorking?: () => void) => Promise<unknown>)[];
  store: CaptureStore;
  top(): CardSection;
  signedIn: boolean;
  transcribe: ApiClient['aiTranscribe'];
}

function rig(entries: ReviewEntry[] = [], extra: Partial<CaptureDeps> = {}): Rig {
  const calls: Rig['calls'] = [];
  const store = new CaptureStore(join(dir, 'capture.json'), () => clock);
  let group = 0;
  const r: Rig = {
    calls,
    sent: [],
    answers: [],
    store,
    signedIn: true,
    transcribe: () => Promise.resolve({ text: ' put it in Career ' }),
    top: () => {
      const s = r.controller.view().sections[0];
      if (s === undefined) throw new Error('no section');
      return s;
    },
    controller: undefined as never,
  };
  const api: Pick<ApiClient, 'aiExtract' | 'aiTranscribe'> = {
    aiTranscribe: (audio, mime) => r.transcribe(audio, mime),
    aiExtract: async (body, signal, onWorking) => {
      r.sent.push(body);
      const next = r.answers.shift();
      if (next === undefined) return { data: { candidates: [] } } as never;
      return (await Promise.race([
        next(onWorking),
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(new ApiError(0, 'OFFLINE', 'aborted'));
          });
        }),
      ])) as never;
    },
  };
  r.controller = new CaptureController({
    api: () => (r.signedIn ? api : undefined),
    data: (op, args) => {
      calls.push({ op, args });
      if (op === 'review') {
        const data = (args as { data: unknown }).data;
        return Promise.resolve({
          ok: true,
          value:
            data === 'junk'
              ? { kind: 'unreadable' }
              : { kind: 'read', entries, folders: [], reason: 'A cat.' },
        });
      }
      return Promise.resolve({ ok: true, value: { groupId: `g${String(++group)}` } });
    },
    queue: makeQueue(),
    store,
    context: () => ({
      now: NOW,
      zone: 'Asia/Kolkata' as IanaZone,
      locale: 'en-IN',
      weekStart: 'monday',
    }),
    onView: () => undefined,
    newId,
    ...extra,
  });
  return r;
}

const failure = (status: number, code: string) => () =>
  Promise.reject(new ApiError(status, code, 'x'));
const ok =
  (data: unknown = {}) =>
  () =>
    Promise.resolve({ data });
const text = { source: 'text' as const, text: 'Hack night 20 Dec', at: NOW };

describe('speech with a capture', () => {
  const spoken = { ...text, instruction: 'tonight', audio: 'c291bmQ=' };

  it('is written down once, joined to what was typed, and shown', async () => {
    const r = rig([entry('A')]);
    let heard = 0;
    r.transcribe = () => {
      heard += 1;
      return Promise.resolve({ text: ' put it in Career ' });
    };
    await r.controller.submit(spoken);
    expect(r.sent[0]?.text).toContain('<instruction>tonight. put it in Career</instruction>');
    expect(r.top().message).toContain('You said: “put it in Career”');
    expect(heard).toBe(1);
  });

  it('shows words that were already written down on this computer, without asking the server', async () => {
    const r = rig([entry('A')]);
    let asked = 0;
    r.transcribe = () => {
      asked += 1;
      return Promise.resolve({ text: 'no' });
    };
    await r.controller.submit({
      ...text,
      instruction: 'tonight. put it in Career',
      said: 'put it in Career',
    });
    expect(r.sent[0]?.text).toContain('<instruction>tonight. put it in Career</instruction>');
    expect(r.top().message).toContain('You said: “put it in Career”');
    expect(asked).toBe(0);
  });

  it('waits with the picture while offline', async () => {
    const r = rig();
    r.transcribe = () => Promise.reject(new ApiError(0, 'OFFLINE', 'x'));
    await r.controller.submit(spoken);
    expect(r.sent).toHaveLength(0);
    expect((await r.controller.state(false)).queued).toHaveLength(1);
    r.transcribe = () => Promise.resolve({ text: 'later' });
    await r.controller.drain();
    expect(r.sent[0]?.text).toContain('<instruction>tonight. later</instruction>');
  });

  it('reads the picture anyway when the words cannot be written down', async () => {
    const r = rig([entry('A')]);
    r.transcribe = () => Promise.reject(new ApiError(503, 'AI_CAPABILITY_UNAVAILABLE', 'x'));
    await r.controller.submit(spoken);
    expect(r.sent[0]?.text).toContain('<instruction>tonight</instruction>');
    expect(r.top().message).toContain('could not be written down');
  });
});

describe('running a capture', () => {
  it('sends the content with context, and adds only what is clicked', async () => {
    const r = rig([entry('A'), entry('B', { duplicate: 'B (Sun)' }), entry('C')]);
    await r.controller.submit({ ...text, instruction: 'to Career' });
    expect(r.sent[0]?.text).toContain('"today":"Wednesday"');
    expect(r.sent[0]?.text).toContain('2026-12-09T14:30+05:30');
    expect(r.sent[0]?.text).toContain('<instruction>to Career</instruction>');
    expect(r.top().state).toBe('results');
    expect(r.calls.filter((c) => c.op === 'add')).toHaveLength(0);
    expect(await r.controller.command({ kind: 'close' })).toEqual({ confirm: 3 });

    const section = r.top().id;
    const [a, b, c] = r.top().rows.map((x) => x.id) as [string, string, string];
    await r.controller.command({ kind: 'title', section, row: a, value: ' Renamed ' });
    await r.controller.command({ kind: 'folder', section, row: a, value: 'dir1' });
    await r.controller.command({ kind: 'addAll', section });
    // The possible duplicate is left for its own click.
    expect(r.top().rows.map((x) => x.status)).toEqual(['added', 'open', 'added']);
    expect(r.calls.at(-1)?.args).toMatchObject({
      entries: [{ draft: { title: 'Renamed' }, directoryId: 'dir1' }, { draft: { title: 'C' } }],
    });
    await r.controller.command({ kind: 'add', section, row: a });
    expect(r.calls.filter((x) => x.op === 'add')).toHaveLength(1);
    await r.controller.command({ kind: 'undo', section, row: c });
    expect(r.top().rows.map((x) => x.status)).toEqual(['undone', 'open', 'undone']);
    await r.controller.command({ kind: 'skip', section, row: b });
    expect(r.store.history[0]).toMatchObject({ found: 3, added: 0, outcome: 'results' });
    expect(JSON.stringify(r.store.history)).not.toContain('Hack');
    expect(await r.controller.command({ kind: 'close' })).toEqual({});
    expect(r.controller.view().sections).toEqual([]);
  });

  it('creates a missing folder only when that was chosen', async () => {
    const r = rig([entry('A', { createPath: 'New/Place' })]);
    await r.controller.submit(text);
    // Chosen without anyone touching the dropdown.
    expect(r.top().rows[0]?.createChosen).toBe(true);
    await r.controller.command({ kind: 'close', confirmed: true });
    await r.controller.submit(text);
    const section = r.top().id;
    const row = r.top().rows[0]?.id ?? '';
    await r.controller.command({ kind: 'folder', section, row, value: '+create' });
    await r.controller.command({ kind: 'add', section, row });
    expect(r.calls.at(-1)?.args).toMatchObject({ entries: [{ createPath: 'New/Place' }] });
  });

  it('says when nothing was found, and reads again with an instruction', async () => {
    const r = rig();
    await r.controller.submit({ ...text, source: 'screen' });
    expect(r.top()).toMatchObject({
      state: 'nothing',
      message: 'A cat.',
      actions: ['instruct', 'recapture'],
    });
    const section = r.top().id;
    await r.controller.command({ kind: 'action', section, action: 'instruct', instruction: 'dog' });
    await new Promise((done) => setTimeout(done, 20));
    expect(r.sent[1]?.text).toContain('<instruction>dog</instruction>');
    const again = await r.controller.command({ kind: 'action', section, action: 'recapture' });
    expect(again).toEqual({ recapture: true });
  });

  it('tries an unreadable answer once more', async () => {
    const r = rig();
    r.answers.push(failure(502, 'AI_BAD_ANSWER'), ok('junk'));
    await r.controller.submit(text);
    expect(r.sent).toHaveLength(2);
    expect(r.top()).toMatchObject({ state: 'error', actions: ['retry', 'instruct'] });
  });

  it.each([
    [0, 'OFFLINE', /offline/, ['retry'], 1],
    [401, 'SESSION_ENDED', /Sign in/, ['signIn'], 1],
    [503, 'AI_UNAVAILABLE', /temporarily/, ['retry'], 1],
    [429, 'AI_QUOTA_EXCEEDED', /Resets at 05:30/, ['keep'], 0],
    [503, 'AI_CAPABILITY_UNAVAILABLE', /Capture from text/, [], 0],
    [400, 'VALIDATION_FAILED', /could not be read/, ['retry'], 0],
  ])('explains %s %s', async (status, code, message, actions, queued) => {
    const r = rig();
    r.answers.push(failure(status, code));
    await r.controller.submit(text);
    expect(r.top().message).toMatch(message);
    expect(r.top().actions).toEqual(actions);
    expect((await r.controller.state(false)).queued).toHaveLength(queued);
    await r.controller.command({ kind: 'dismiss', section: r.top().id });
    expect((await r.controller.state(false)).queued).toHaveLength(0);
  });

  it('keeps a capture on request when the day is used up', async () => {
    const r = rig();
    r.answers.push(failure(429, 'AI_QUOTA_EXCEEDED'));
    await r.controller.submit(text);
    await r.controller.command({ kind: 'action', section: r.top().id, action: 'keep' });
    expect((await r.controller.state(false)).queued).toHaveLength(1);
    expect(r.top().message).toMatch(/Saved on this device/);
  });

  it('waits for a sign-in, then reads what was waiting', async () => {
    const r = rig([entry('A')]);
    r.signedIn = false;
    await r.controller.submit(text);
    expect(r.top().actions).toEqual(['signIn']);
    expect(r.store.history[0]?.outcome).toBe('signed-out');
    expect(
      await r.controller.command({ kind: 'action', section: r.top().id, action: 'signIn' }),
    ).toEqual({ signIn: true });
    await r.controller.drain();
    expect(r.sent).toHaveLength(0);
    r.signedIn = true;
    r.answers.push(ok());
    await r.controller.drain();
    expect(r.controller.view().sections.map((s) => s.state)).toEqual(['results']);
    expect((await r.controller.state(false)).queued).toHaveLength(0);
  });

  it('keeps waiting while the server says it is still reading, up to a limit', async () => {
    const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
    const slow = rig([entry('A')], { timeoutMs: 150 });
    slow.answers.push(async (onWorking) => {
      for (let i = 0; i < 6; i++) {
        await wait(50);
        onWorking?.();
      }
      expect(slow.top().message).toContain('Still reading');
      return { data: {} };
    });
    await slow.controller.submit(text);
    expect(slow.top().state).toBe('results');
    expect(slow.top().message).toBeUndefined();

    const endless = rig([], { timeoutMs: 150, maxMs: 300 });
    let tick: ReturnType<typeof setInterval> | undefined;
    endless.answers.push((onWorking) => {
      tick = setInterval(() => onWorking?.(), 30);
      return new Promise(() => undefined);
    });
    await endless.controller.submit(text);
    clearInterval(tick);
    expect(endless.top().message).toBe('Reading took too long.');
  });

  it('gives up on a slow answer, and drops a cancelled one', async () => {
    const slow = rig([], { timeoutMs: 20 });
    slow.answers.push(() => new Promise(() => undefined));
    await slow.controller.submit(text);
    expect(slow.top().message).toBe('Reading took too long.');

    const cancelled = rig();
    cancelled.answers.push(() => new Promise(() => undefined));
    const running = cancelled.controller.submit(text);
    await cancelled.controller.command({ kind: 'dismiss', section: cancelled.top().id });
    await running;
    expect(cancelled.controller.view().sections).toEqual([]);
    expect((await cancelled.controller.state(false)).queued).toHaveLength(0);
  });

  it('remembers settings, forgets history on request and after a month', async () => {
    const r = rig();
    r.controller.update({ cardCorner: 'top-right' });
    r.controller.fail('screen', 'This area looks empty or protected.', ['recapture']);
    await r.controller.submit(text);
    const again = new CaptureStore(join(dir, 'capture.json'), () => clock);
    expect(again.settings.cardCorner).toBe('top-right');
    expect(again.history).toHaveLength(1);
    clock += 31 * 86_400_000;
    expect(again.history).toHaveLength(0);
    r.controller.clearHistory();
    expect((await r.controller.state(true)).history).toEqual([]);
  });
});
