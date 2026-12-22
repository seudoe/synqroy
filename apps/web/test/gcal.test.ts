import '../src/platform/pageGlobals.js';
import { describe, expect, it } from 'vitest';
import { gcalTokenStore, redirectGcal, returnedGcal } from '../src/gcal.js';
import { newKey, secretCipher } from '../src/platform/cipher.js';

const memory = (): Storage => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  } as unknown as Storage;
};

describe('Google Calendar in the browser', () => {
  it('keeps the token sealed, and forgets it', async () => {
    const storage = memory();
    const key = await newKey();
    const store = gcalTokenStore(
      storage,
      secretCipher(() => Promise.resolve(key)),
    );
    expect(await store.load()).toBeUndefined();
    await store.save('refresh-token-123');
    expect(JSON.stringify(storage)).not.toContain('refresh-token-123');
    expect(storage.getItem('synqroy.gcalToken')).not.toContain('refresh-token-123');
    expect(await store.load()).toBe('refresh-token-123');
    await store.clear();
    expect(await store.load()).toBeUndefined();
  });

  it('leaves for Google and picks the answer up once, on the way back', async () => {
    const tab = memory();
    const went: string[] = [];
    const out = redirectGcal(
      tab,
      () => '/user/pat/calendar',
      (url) => went.push(url),
    );
    // The server reads port 0 as the web app, and this page never gets an answer: it is gone.
    expect((await out.listen()).port).toBe(0);
    await out.open('https://s.test/v1/gcal/start?port=0&state=abc12345');
    expect(went).toEqual(['https://s.test/v1/gcal/start?port=0&state=abc12345']);

    const back = new URL('https://s.test/gcal/return?ticket=t1&state=abc12345');
    expect(returnedGcal(tab, new URL('https://s.test/user/pat/calendar'))).toBeUndefined();
    expect(returnedGcal(tab, back)).toEqual({
      ticket: 't1',
      error: null,
      state: 'abc12345',
      expected: 'abc12345',
      back: '/user/pat/calendar',
    });
    // Used once.
    expect(returnedGcal(tab, back)).toBeUndefined();
  });

  it('carries a refusal back too', () => {
    const tab = memory();
    tab.setItem('synqroy.gcal', JSON.stringify({ state: 's', back: '/user' }));
    const r = returnedGcal(tab, new URL('https://s.test/gcal/return?error=denied&state=s'));
    expect(r).toMatchObject({ ticket: null, error: 'denied', expected: 's' });
  });
});
