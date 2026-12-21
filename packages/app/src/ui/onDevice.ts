/** Speech recognized on this computer, while it is being said. */
import type { SpeechLink } from '../ipc/speech.js';
import { base64Bytes } from './recorder.js';
import type { Recorder } from './recorder.js';

/** About half a minute of speech in one go at most. */
const MOST_SAMPLES = 16_000 * 30;

export interface Spoken {
  /** The words, once the last sound is in. Rejects when speech stopped working. */
  finish(): Promise<string>;
  cancel(): void;
}

/** 16-bit samples as base64. */
export function pcm16(samples: Float32Array): string {
  const ints = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    ints[i] = Math.round(Math.max(-1, Math.min(1, samples[i] ?? 0)) * 32767);
  }
  return base64Bytes(new Uint8Array(ints.buffer));
}

/**
 * Starts listening to a recording, or returns nothing when the model is not ready (it starts
 * downloading, so it is there next time). Sound that comes in while the recognizer is still
 * loading is kept and sent together.
 */
export async function listenOnDevice(
  link: SpeechLink,
  made: Recorder,
  show: (words: string) => void,
): Promise<Spoken | undefined> {
  if ((await link.status(true)).state !== 'ready') return undefined;
  const opened = link.open();
  let waiting: Float32Array[] = [];
  let over = false;
  let broken: unknown;
  let pumping: Promise<void> = Promise.resolve();

  const send = async (): Promise<void> => {
    const id = await opened;
    if (id === null) throw new Error('Speech is not available.');
    while (waiting.length > 0 && !over) {
      let size = 0;
      const batch: Float32Array[] = [];
      while (waiting.length > 0 && size < MOST_SAMPLES) {
        const next = waiting.shift();
        if (next === undefined) break;
        batch.push(next);
        size += next.length;
      }
      const all = new Float32Array(size);
      let at = 0;
      for (const part of batch) {
        all.set(part, at);
        at += part.length;
      }
      show(await link.feed(id, pcm16(all)));
    }
  };
  const pump = (): void => {
    pumping = pumping.then(send).catch((e: unknown) => {
      broken = e;
    });
  };

  const untap = made.tap((samples) => {
    if (over) return;
    waiting.push(samples);
    pump();
  });

  return {
    finish: async () => {
      untap();
      pump();
      await pumping;
      if (broken !== undefined)
        throw broken instanceof Error ? broken : new Error('Speech failed.');
      const id = await opened;
      if (id === null) throw new Error('Speech is not available.');
      over = true;
      return await link.close(id, true);
    },
    cancel: () => {
      untap();
      over = true;
      waiting = [];
      void opened
        .then((id) => (id === null ? undefined : link.close(id, false)))
        .catch(() => undefined);
    },
  };
}
