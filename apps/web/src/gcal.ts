/**
 * Google Calendar sync in the browser. Google's sign-in leaves this page for the server's and comes
 * back to `/gcal/return`, so what it needs then waits in this tab's storage, as the account's own
 * sign-in does. The Google token is kept in this browser, encrypted with a key that can be used but
 * not read out.
 */
import type { GcalDeps, Loopback } from '@synqroy/app/control/gcal';
import type { SecretCipher } from '@synqroy/host/mainHandlers';
import { Buffer } from './platform/buffer.js';
import type { KeyValue } from './stores.js';

/** Google Calendar and Gmail share the server's sign-in; each keeps its own pending answer and token. */
export type GoogleService = 'calendar' | 'gmail';
const KEY: Record<GoogleService, string> = { calendar: 'synqroy.gcal', gmail: 'synqroy.gmail' };
const TOKEN: Record<GoogleService, string> = {
  calendar: 'synqroy.gcalToken',
  gmail: 'synqroy.gmailToken',
};

interface Pending {
  readonly state: string;
  /** Where in this site to land again: the page the person was on. */
  readonly back: string;
}

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
};
const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The refresh token, sealed in this browser's storage. */
export function gcalTokenStore(
  storage: KeyValue,
  cipher: SecretCipher,
  service: GoogleService = 'calendar',
): GcalDeps['token'] {
  return {
    load: async () => {
      try {
        const text = storage.getItem(TOKEN[service]);
        return text === null ? undefined : await cipher.decrypt(Buffer.from(fromBase64(text)));
      } catch {
        return undefined;
      }
    },
    save: async (token) => {
      storage.setItem(TOKEN[service], toBase64(await cipher.encrypt(token)));
    },
    clear: () => {
      storage.removeItem(TOKEN[service]);
      return Promise.resolve();
    },
  };
}

/**
 * Leaves for Google's sign-in, which comes back as a new page load. `listen` hands back something
 * that never answers: this page is gone by then, and `returnedGcal` picks the answer up.
 */
export function redirectGcal(
  tab: KeyValue,
  here: () => string,
  go: (url: string) => void,
  service: GoogleService = 'calendar',
): Pick<GcalDeps, 'listen' | 'open'> {
  return {
    listen: (): Promise<Loopback> =>
      Promise.resolve({
        // The server reads 0 as "the web app, on this same address".
        port: 0,
        result: new Promise(() => undefined),
        close: () => undefined,
      }),
    open: (url) => {
      const state = new URL(url).searchParams.get('state') ?? '';
      const pending: Pending = { state, back: here() };
      tab.setItem(KEY[service], JSON.stringify(pending));
      go(url);
      return Promise.resolve();
    },
  };
}

/** What `/gcal/return` brought back, if this tab asked for it. Each answer is used once. */
export function returnedGcal(
  tab: KeyValue,
  url: URL,
  service: GoogleService = 'calendar',
):
  | {
      ticket: string | null;
      error: string | null;
      state: string | null;
      expected: string;
      back: string;
    }
  | undefined {
  if (url.pathname !== '/gcal/return') return undefined;
  // The server says which one the sign-in was for; an answer with no word on it is Calendar's.
  const asked: GoogleService = url.searchParams.get('service') === 'gmail' ? 'gmail' : 'calendar';
  if (asked !== service) return undefined;
  const text = tab.getItem(KEY[service]);
  if (text === null) return undefined;
  tab.removeItem(KEY[service]);
  const pending = JSON.parse(text) as Pending;
  return {
    ticket: url.searchParams.get('ticket'),
    error: url.searchParams.get('error'),
    state: url.searchParams.get('state'),
    expected: pending.state,
    back: pending.back,
  };
}
