import { describe, expect, it } from 'vitest';
import type { SpeechLink } from '../ipc/speech.js';
import { listenOnDevice, pcm16 } from './onDevice.js';
import type { Recorder } from './recorder.js';

function rig(state: 'ready' | 'missing' = 'ready') {
  const calls: string[] = [];
  let tap: (s: Float32Array) => void = () => undefined;
  let release: () => void = () => undefined;
  const opening = new Promise<void>((resolve) => {
    release = resolve;
  });
  const link: SpeechLink = {
    status: (prepare) => {
      calls.push(`status ${String(prepare)}`);
      return Promise.resolve({ state });
    },
    open: async () => {
      await opening;
      calls.push('open');
      return 's1';
    },
    feed: (_id, pcm) => {
      calls.push(`feed ${String(pcm.length)}`);
      return Promise.resolve(`words ${String(calls.length)}`);
    },
    close: (_id, keep) => {
      calls.push(`close ${String(keep)}`);
      return Promise.resolve(keep ? 'all the words' : '');
    },
  };
  const made = {
    tap: (cb: (s: Float32Array) => void) => {
      tap = cb;
      return () => {
        tap = () => undefined;
      };
    },
  } as unknown as Recorder;
  return {
    calls,
    link,
    made,
    say: (n: number) => {
      tap(new Float32Array(n));
    },
    release,
  };
}

describe('speech on this computer', () => {
  it('is skipped, and the download started, while the model is missing', async () => {
    const r = rig('missing');
    expect(await listenOnDevice(r.link, r.made, () => undefined)).toBeUndefined();
    expect(r.calls).toEqual(['status true']);
  });

  it('keeps sound while the recognizer loads, sends it together, and returns the words', async () => {
    const r = rig();
    const shown: string[] = [];
    const spoken = await listenOnDevice(r.link, r.made, (w) => shown.push(w));
    r.say(1000);
    r.say(1000);
    r.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.say(500);
    expect(await spoken?.finish()).toBe('all the words');
    expect(r.calls.filter((c) => c.startsWith('feed')).length).toBeLessThan(3);
    expect(r.calls.at(-1)).toBe('close true');
    expect(shown.length).toBeGreaterThan(0);
  });

  it('throws away what was said when cancelled', async () => {
    const r = rig();
    const spoken = await listenOnDevice(r.link, r.made, () => undefined);
    r.release();
    r.say(100);
    spoken?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.calls.at(-1)).toBe('close false');
  });

  it('writes 16-bit samples', () => {
    expect(atob(pcm16(new Float32Array([0, 1, -1])))).toHaveLength(6);
  });
});
