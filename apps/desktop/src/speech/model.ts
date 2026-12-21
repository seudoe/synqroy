/**
 * The speech model: OpenAI's Whisper "base" for English (MIT, 160 MB), in the compact 8-bit form
 * that sherpa-onnx runs. It is fetched once on first use and kept in the app's data folder. Every
 * file is checked against the checksum below, and the address is pinned to one revision, so what
 * is downloaded is exactly what was tried.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface ModelFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

export interface Model {
  /** Folder name inside the speech folder. */
  readonly id: string;
  readonly base: string;
  readonly files: readonly ModelFile[];
}

export const MODEL: Model = {
  id: 'whisper-base-en',
  base: 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base.en/resolve/59eea950fc76df2453efb57e6c0fd334548e8ffe/',
  files: [
    {
      name: 'base.en-encoder.int8.onnx',
      size: 29_120_534,
      sha256: 'ef6b936f4c9b1d90a3b68634b60c4ed8576b26172b33c2535ec0e933c9edb823',
    },
    {
      name: 'base.en-decoder.int8.onnx',
      size: 130_669_978,
      sha256: 'f7162ad6db2dbef16cfaeaa7f945b9d7dd9c1b8d472f6aca82f2273d185e4d41',
    },
    {
      name: 'base.en-tokens.txt',
      size: 835_554,
      sha256: '306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930',
    },
  ],
};

export const modelDir = (root: string, model: Model = MODEL): string => join(root, model.id);

/** Every file is there at its full size. (The checksum was checked when it was downloaded.) */
export async function modelPresent(root: string, model: Model = MODEL): Promise<boolean> {
  try {
    for (const f of model.files) {
      if ((await stat(join(modelDir(root, model), f.name))).size !== f.size) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Downloads what is missing. A file that does not match is deleted and the download fails. */
export async function downloadModel(
  root: string,
  fetchFile: typeof fetch,
  onProgress: (percent: number) => void,
  model: Model = MODEL,
): Promise<void> {
  const dir = modelDir(root, model);
  await mkdir(dir, { recursive: true });
  const total = model.files.reduce((n, f) => n + f.size, 0);
  let before = 0;
  for (const f of model.files) {
    const target = join(dir, f.name);
    const have = await stat(target).then(
      (s) => s.size === f.size,
      () => false,
    );
    if (!have) {
      const part = `${target}.part`;
      const response = await fetchFile(new URL(f.name, model.base));
      if (!response.ok || response.body === null) {
        throw new Error(`The speech model could not be downloaded (${String(response.status)}).`);
      }
      const hash = createHash('sha256');
      let got = 0;
      const out = createWriteStream(part);
      try {
        const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        for (;;) {
          const { done, value } = await reader.read();
          if (value === undefined) break;
          if (done) break;
          hash.update(value);
          got += value.length;
          onProgress(Math.min(99, Math.floor(((before + got) / total) * 100)));
          await new Promise<void>((resolve, reject) => {
            out.write(value, (error) => {
              if (error) reject(error);
              else resolve();
            });
          });
        }
        await new Promise<void>((resolve) => out.end(resolve));
        if (got !== f.size || hash.digest('hex') !== f.sha256) {
          throw new Error('The downloaded speech model did not match what was expected.');
        }
        await rename(part, target);
      } catch (e) {
        out.destroy();
        await rm(part, { force: true });
        throw e;
      }
    }
    before += f.size;
  }
  onProgress(100);
}
