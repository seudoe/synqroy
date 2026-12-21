/**
 * The speech model: a streaming English recognizer (Apache-2.0, 71 MB), fetched once on first use
 * and kept in the app's data folder. Every file is checked against the checksum below, and the
 * address is pinned to one revision, so what is downloaded is exactly what was tried.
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

const CHUNK = 'chunk-16-left-128.int8.onnx';

export const MODEL: Model = {
  id: 'zipformer-en-2023-06-26',
  base: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/672fbf1b30579d6585301139bb363f42a0ad4a24/',
  files: [
    {
      name: `encoder-epoch-99-avg-1-${CHUNK}`,
      size: 71_083_163,
      sha256: '563fde436d16cf7607cf408cd6b30909819d03162652ef389c2450ced3f45ac1',
    },
    {
      name: `decoder-epoch-99-avg-1-${CHUNK}`,
      size: 1_307_236,
      sha256: '98da299f471e38bb4e1a8df579b8cc9122d6039576a77e357b3c60f17dd83b02',
    },
    {
      name: `joiner-epoch-99-avg-1-${CHUNK}`,
      size: 259_335,
      sha256: 'd944208d660d67c8d72cd2acaeac971fa5ceb8c80e76c1968148846fedd6e297',
    },
    {
      name: 'tokens.txt',
      size: 5048,
      sha256: '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb',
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
