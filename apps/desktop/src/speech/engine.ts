/**
 * Speech to text on this computer. The model runs in its own process (a native add-on, kept apart
 * so a crash cannot take the app down), loaded when speech is first used and let go after a while.
 */
import { randomUUID } from 'node:crypto';
import type { SpeechLink, SpeechStatus } from '@synqroy/app/ipc/speech';
import { downloadModel, modelDir, modelPresent } from './model.js';

/** The part of a utility process that is used here. */
export interface Child {
  postMessage(message: unknown): void;
  on(event: 'message', cb: (message: unknown) => void): unknown;
  on(event: 'exit', cb: () => void): unknown;
  kill(): boolean;
}

type FromChild =
  | { readonly type: 'ready' }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'text'; readonly seq: number; readonly text: string };

export interface SpeechOptions {
  /** Where the model lives. */
  readonly root: string;
  readonly fork: () => Child;
  readonly fetch: typeof fetch;
  /** Whether the native add-on exists for this kind of computer. */
  readonly supported: boolean;
  /** How long an unused recognizer stays loaded. */
  readonly keepMs?: number;
  readonly log?: (message: string) => void;
}

const ANSWER_MS = 20_000;
const START_MS = 60_000;

/**
 * The model writes in capitals without punctuation: make it read like a sentence somebody typed.
 */
export function tidy(text: string): string {
  const t = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\bi\b/g, 'I');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export class SpeechEngine implements SpeechLink {
  private present: boolean | undefined;
  private percent: number | undefined;
  private failed = false;
  private child: Child | undefined;
  private starting: Promise<Child> | undefined;
  private seq = 0;
  private readonly waiting = new Map<number, (text: string) => void>();
  private readonly sessions = new Set<string>();
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly o: SpeechOptions) {}

  /** Known without asking: the model has been seen on disk. */
  isReady(): boolean {
    return this.present === true;
  }

  async status(prepare: boolean): Promise<SpeechStatus> {
    if (!this.o.supported) return { state: 'unsupported' };
    this.present ??= await modelPresent(this.o.root);
    if (this.present) return { state: 'ready' };
    if (this.percent !== undefined) return { state: 'downloading', percent: this.percent };
    if (prepare) {
      this.failed = false;
      this.percent = 0;
      void downloadModel(this.o.root, this.o.fetch, (p) => {
        this.percent = p;
      })
        .then(() => {
          this.present = true;
        })
        .catch((e: unknown) => {
          this.failed = true;
          this.o.log?.(e instanceof Error ? e.message : 'The speech model download failed.');
        })
        .finally(() => {
          this.percent = undefined;
        });
      return { state: 'downloading', percent: 0 };
    }
    return { state: this.failed ? 'failed' : 'missing' };
  }

  async open(): Promise<string | null> {
    if ((await this.status(false)).state !== 'ready') return null;
    let child: Child;
    try {
      child = await this.start();
    } catch (e) {
      this.failed = true;
      this.o.log?.(e instanceof Error ? e.message : 'Speech could not be started.');
      return null;
    }
    clearTimeout(this.idle);
    const id = randomUUID();
    this.sessions.add(id);
    child.postMessage({ type: 'open', id });
    return id;
  }

  async feed(id: string, pcm: string): Promise<string> {
    const samples = toFloat(pcm);
    return await this.ask(id, { type: 'audio', id, samples });
  }

  async close(id: string, keep: boolean): Promise<string> {
    if (!this.sessions.has(id)) return '';
    try {
      if (keep) return await this.ask(id, { type: 'close', id, keep });
      this.child?.postMessage({ type: 'close', id, keep });
      return '';
    } finally {
      this.sessions.delete(id);
      this.letGoLater();
    }
  }

  stop(): void {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = undefined;
  }

  private ask(id: string, message: object): Promise<string> {
    const child = this.child;
    if (child === undefined || !this.sessions.has(id)) {
      return Promise.reject(new Error('Speech is not running.'));
    }
    return new Promise<string>((resolve, reject) => {
      const seq = ++this.seq;
      const timer = setTimeout(() => {
        this.waiting.delete(seq);
        reject(new Error('Speech took too long.'));
      }, ANSWER_MS);
      this.waiting.set(seq, (text) => {
        clearTimeout(timer);
        resolve(tidy(text));
      });
      child.postMessage({ ...message, seq });
    });
  }

  private start(): Promise<Child> {
    if (this.child !== undefined) return Promise.resolve(this.child);
    this.starting ??= new Promise<Child>((resolve, reject) => {
      const child = this.o.fork();
      const lost = (): void => {
        if (this.child === child) this.child = undefined;
        this.starting = undefined;
        this.sessions.clear();
        for (const answer of this.waiting.values()) answer('');
        this.waiting.clear();
        reject(new Error('Speech stopped.'));
      };
      child.on('exit', lost);
      child.on('message', (raw) => {
        const m = raw as FromChild;
        if (m.type === 'ready') {
          this.child = child;
          resolve(child);
        } else if (m.type === 'error') {
          child.kill();
          reject(new Error(m.message));
        } else {
          this.waiting.get(m.seq)?.(m.text);
          this.waiting.delete(m.seq);
        }
      });
      child.postMessage({ type: 'init', dir: modelDir(this.o.root) });
      setTimeout(() => {
        if (this.child !== child) {
          child.kill();
          reject(new Error('Speech took too long to start.'));
        }
      }, START_MS).unref();
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private letGoLater(): void {
    if (this.sessions.size > 0) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.stop();
    }, this.o.keepMs ?? 300_000);
    this.idle.unref();
  }
}

function toFloat(pcm: string): Float32Array {
  const bytes = Buffer.from(pcm, 'base64');
  const ints = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
  const out = new Float32Array(ints.length);
  for (let i = 0; i < ints.length; i += 1) out[i] = (ints[i] ?? 0) / 32768;
  return out;
}
