/** Captures waiting for a connection or a sign-in, encrypted on this device (prompt 10 §8). */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptureSource } from '@synqroy/app/capture';

export interface CaptureRequest {
  readonly source: CaptureSource;
  readonly image?: string;
  readonly text?: string;
  readonly instruction?: string;
  /** Speech not written down yet: base64 WebM. */
  readonly audio?: string;
  /** What was said, written down on this computer: shown with the result. */
  readonly said?: string;
  /** When it was captured. */
  readonly at: string;
}

export interface Cipher {
  available(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(blob: Buffer): Promise<string>;
}

export const MAX_QUEUED = 20;
export const QUEUE_HOURS = 24;

export class CaptureQueue {
  constructor(
    private readonly dir: string,
    private readonly cipher: Cipher,
    private readonly now: () => number,
    private readonly newId: () => string,
  ) {}

  /** `undefined` when it cannot be kept: no encryption here, or the queue is full. */
  async add(request: CaptureRequest): Promise<string | undefined> {
    if (!(await this.cipher.available()) || (await this.list()).length >= MAX_QUEUED) {
      return undefined;
    }
    await mkdir(this.dir, { recursive: true });
    const id = this.newId();
    await writeFile(this.file(id), await this.cipher.encrypt(JSON.stringify(request)));
    return id;
  }

  /** Oldest first. Anything expired or unreadable is removed. */
  async list(): Promise<(CaptureRequest & { readonly id: string })[]> {
    const names = await readdir(this.dir).catch(() => []);
    const all: (CaptureRequest & { id: string })[] = [];
    for (const name of names.filter((n) => n.endsWith('.bin'))) {
      const id = name.slice(0, -4);
      try {
        const request = JSON.parse(
          await this.cipher.decrypt(await readFile(this.file(id))),
        ) as CaptureRequest;
        if (this.now() - Date.parse(request.at) < QUEUE_HOURS * 3_600_000) {
          all.push({ ...request, id });
          continue;
        }
      } catch {
        /* written by another user account, or half written */
      }
      await this.remove(id);
    }
    return all.sort((a, b) => a.at.localeCompare(b.at));
  }

  async remove(id: string): Promise<void> {
    if (/^[\w-]+$/.test(id)) await rm(this.file(id), { force: true });
  }

  private file(id: string): string {
    return join(this.dir, `${id}.bin`);
  }
}
