/**
 * `utilityProcess` entry: the speech recognizer, behind a message port to main.
 *
 * Whisper reads a whole recording at once, so "live" words come from reading what has been said so
 * far again every little while. The base model does that in well under a second for a sentence.
 * Whisper takes at most 30 seconds at a time, so a long recording is closed off in pieces.
 */
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { MessageEvent } from 'electron';

interface Stream {
  acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void;
}
interface Recognizer {
  createStream(): Stream;
  decode(s: Stream): void;
  getResult(s: Stream): { text: string };
}
interface Sherpa {
  OfflineRecognizer: new (config: object) => Recognizer;
}

type Incoming =
  | { readonly type: 'init'; readonly dir: string }
  | { readonly type: 'open'; readonly id: string }
  | { readonly type: 'audio'; readonly id: string; readonly seq: number; samples: Float32Array }
  | { readonly type: 'close'; readonly id: string; readonly seq?: number; readonly keep: boolean };

/** What has been said in one recording. */
interface Session {
  /** Finished pieces of text, from earlier pieces of audio. */
  done: string;
  /** Audio of the piece being spoken now. */
  parts: Float32Array[];
  length: number;
  /** How much of that audio the last reading covered. */
  read: number;
  /** The words for the piece being spoken now. */
  now: string;
}

const RATE = 16_000;
/** Read again after this much new sound (0.75 s). */
const EVERY = RATE * 0.75;
/** Whisper's limit is 30 s; close the piece off a little before it. */
const PIECE = RATE * 26;
/** Below this loudness it is room noise, and Whisper would make words up. */
const QUIET = 0.004;

const port = process.parentPort;
const sessions = new Map<string, Session>();
let recognizer: Recognizer | undefined;

const join16 = (s: Session): Float32Array => {
  const all = new Float32Array(s.length);
  let at = 0;
  for (const part of s.parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};

const loudness = (samples: Float32Array): number => {
  let sum = 0;
  for (const x of samples) sum += x * x;
  return Math.sqrt(sum / Math.max(1, samples.length));
};

/** Whisper writes things like "[BLANK_AUDIO]" or "(silence)" for nothing at all. */
const real = (text: string): string => (/^[[(].*[\])]$/.test(text.trim()) ? '' : text.trim());

function read(s: Session): void {
  if (recognizer === undefined) return;
  s.read = s.length;
  const samples = join16(s);
  if (loudness(samples) < QUIET) {
    s.now = '';
    return;
  }
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: RATE, samples });
  recognizer.decode(stream);
  s.now = real(recognizer.getResult(stream).text);
}

const said = (s: Session): string => [s.done, s.now].filter((t) => t !== '').join(' ');

port.on('message', (e: MessageEvent) => {
  const m = e.data as Incoming;
  try {
    if (m.type === 'init') {
      const sherpa = createRequire(__filename)('sherpa-onnx-node') as Sherpa;
      recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: RATE, featureDim: 80 },
        modelConfig: {
          whisper: {
            encoder: join(m.dir, 'base.en-encoder.int8.onnx'),
            decoder: join(m.dir, 'base.en-decoder.int8.onnx'),
            language: 'en',
            task: 'transcribe',
            tailPaddings: -1,
          },
          tokens: join(m.dir, 'base.en-tokens.txt'),
          numThreads: Math.max(1, Math.min(4, availableParallelism() - 1)),
          provider: 'cpu',
          debug: 0,
        },
      });
      port.postMessage({ type: 'ready' });
      return;
    }
    if (recognizer === undefined) return;
    if (m.type === 'open') {
      sessions.set(m.id, { done: '', parts: [], length: 0, read: 0, now: '' });
    } else if (m.type === 'audio') {
      const s = sessions.get(m.id);
      if (s === undefined) return;
      s.parts.push(m.samples);
      s.length += m.samples.length;
      if (s.length - s.read >= EVERY) read(s);
      if (s.length >= PIECE) {
        // Close this piece off and start the next one, so no word is cut off by the 30 s limit.
        read(s);
        s.done = said(s);
        s.now = '';
        s.parts = [];
        s.length = 0;
        s.read = 0;
      }
      port.postMessage({ type: 'text', seq: m.seq, text: said(s) });
    } else {
      const s = sessions.get(m.id);
      sessions.delete(m.id);
      if (s === undefined || !m.keep || m.seq === undefined) return;
      if (s.length > s.read) read(s);
      port.postMessage({ type: 'text', seq: m.seq, text: said(s) });
    }
  } catch (error) {
    port.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'Speech failed.',
    });
  }
});
