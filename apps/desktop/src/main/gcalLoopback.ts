/**
 * The desktop half of linking Google Calendar: a one-time listener on this computer that the
 * server's page redirects back to, carrying a ticket (never a token).
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { GcalDeps, Loopback } from '@synqroy/app/control/gcal';
import type { Cipher } from './signIn.js';

const WAIT_MS = 10 * 60_000;

export async function gcalLoopback(): Promise<Loopback> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  let finish!: (v: Awaited<Loopback['result']>) => void;
  let abandon!: (e: Error) => void;
  const result = new Promise<Awaited<Loopback['result']>>((resolve, reject) => {
    finish = resolve;
    abandon = reject;
  });
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
    abandon(new Error('closed'));
  };
  const timer = setTimeout(close, WAIT_MS);
  timer.unref();

  listener.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${String(port)}`);
    if (url.pathname !== '/callback') {
      res.writeHead(404, { connection: 'close' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    res.end('You can close this tab and go back to Synqroy.');
    finish({
      ticket: url.searchParams.get('ticket'),
      error: url.searchParams.get('error'),
      state: url.searchParams.get('state'),
    });
    setTimeout(close, 200).unref();
  });
  return { port, result, close };
}

/** The Google refresh token, kept encrypted by the operating system. */
export function tokenFile(path: string, cipher: Cipher): GcalDeps['token'] {
  return {
    load: async () => {
      try {
        const blob = Buffer.from(await readFile(path, 'utf8'), 'base64');
        return await cipher.decrypt(blob);
      } catch {
        return undefined;
      }
    },
    save: async (token) => {
      if (!(await cipher.available())) throw new Error('Secure storage is not available.');
      await writeFile(path, (await cipher.encrypt(token)).toString('base64'), 'utf8');
    },
    clear: () => rm(path, { force: true }),
  };
}
