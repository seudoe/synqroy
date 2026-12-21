import { describe, expect, it } from 'vitest';
import { ManifestSchema, type Manifest } from '@synqroy/protocol';
import type { ExtensionUiEvent } from './uiTypes.js';
import { ContributionRegistry } from './contributions.js';
import type { HandlerCtx } from './router.js';

const manifest: Manifest = ManifestSchema.parse({
  manifestVersion: 1,
  id: 'acme.demo',
  displayName: 'Demo',
  version: '1.0.0',
  description: 'd',
  engines: { synqroy: '^1.0.0', api: '^1.0.0' },
  main: 'dist/e.js',
  platforms: ['desktop'],
  capabilities: { required: ['commands', 'network'], optional: ['notifications.show'] },
  network: { origins: ['https://site.test', 'https://*.cdn.test'] },
  contributes: {
    commands: [{ id: 'go', title: 'Go' }],
    statusBar: [{ id: 's', command: 'go' }],
    views: [{ id: 'v', title: 'V', location: 'main', entry: 'ui/index.html' }],
    menus: { 'calendar/toolbar': [{ command: 'go' }, { command: 'app.quit' }] },
  },
});

function setup(approved: string[] = []) {
  const events: ExtensionUiEvent[] = [];
  const ran: string[] = [];
  const granted: string[] = [];
  const opened: string[] = [];
  const reg = new ContributionRegistry({
    ids: () => [manifest.id],
    manifestOf: () => manifest,
    isRunnable: () => true,
    isDev: () => false,
    mountOf: () => null,
    toWorker: () => true,
    emit: (e) => events.push(e),
    openExternal: (u) => opened.push(u),
    runCommand: (_id, c) => Promise.resolve(ran.push(c) > 0),
    grant: (_id, c) => Promise.resolve(granted.push(c) > 0),
  });
  const abort = new AbortController();
  const ctx = {
    conn: { extensionId: manifest.id },
    state: { approved: new Set(approved) },
    signal: abort.signal,
  } as unknown as HandlerCtx;
  const call = async (method: string, params: unknown) => {
    const handler = reg.handlers()[method];
    if (handler === undefined) throw new Error(method);
    return handler(params, ctx);
  };
  const code = async (method: string, params: unknown): Promise<string> => {
    const r = await call(method, params);
    return r.ok ? 'OK' : r.error.code;
  };
  return { reg, call, code, events, ran, granted, opened, abort };
}

describe('contribution registry', () => {
  it('offers declared commands and only menu entries that point at them', () => {
    const ui = setup().reg.snapshot();
    expect(ui.commands.map((c) => c.title)).toEqual(['Demo: Go']);
    expect(ui.menus.map((m) => m.command)).toEqual(['go']);
  });

  it('@security opens only https addresses on a site the manifest declares', async () => {
    const t = setup();
    expect(await t.code('window.openExternal', { url: 'https://site.test/a?b=1' })).toBe('OK');
    expect(await t.code('window.openExternal', { url: 'https://x.cdn.test/a' })).toBe('OK');
    expect(t.opened).toEqual(['https://site.test/a?b=1', 'https://x.cdn.test/a']);
    for (const url of [
      'http://site.test/a',
      'https://evil.test/a',
      'https://site.test.evil.test/',
      'https://user:pw@site.test/',
      'https://cdn.test/',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'ms-msdt:/id',
    ]) {
      expect(await t.code('window.openExternal', { url })).toBe('NETWORK_ORIGIN_DENIED');
    }
    expect(await t.code('window.openExternal', { url: 'not an address' })).toBe(
      'VALIDATION_FAILED',
    );
    expect(t.opened).toHaveLength(2);
  });

  it('@security refuses reserved status text, undeclared ids and built-in commands', async () => {
    const t = setup();
    expect(await t.code('statusBar.update', { id: 's', text: 'Sync done' })).toBe(
      'VALIDATION_FAILED',
    );
    expect(await t.code('statusBar.update', { id: 'other', text: 'x' })).toBe('NOT_FOUND');
    expect(await t.code('commands.execute', { id: 'app.quit' })).toBe('NOT_FOUND');
    expect(await t.code('statusBar.update', { id: 's', text: 'ok‮!' })).toBe('OK');
    expect(t.reg.snapshot().statusItems[0]).toMatchObject({ text: 'ok !', command: 'go' });
    expect(await t.code('commands.execute', { id: 'go' })).toBe('OK');
    expect(t.ran).toEqual(['go']);
  });

  it('keeps one question open at a time and accepts only offered choices', async () => {
    const t = setup();
    const first = t.call('window.showQuickPick', { items: [{ id: 'a', label: 'A' }] });
    expect(await t.code('window.showInputBox', { prompt: 'p' })).toBe('RATE_LIMITED');
    const id = t.reg.snapshot().prompts[0]?.promptId ?? '';
    expect(t.reg.answer(id, 'zz')).toBe(false);
    expect(t.reg.answer(id, 'a')).toBe(true);
    expect(await first).toEqual({ ok: true, value: 'a' });
  });

  it('cancels a question when the request or the extension goes away', async () => {
    const t = setup();
    const asked = t.call('window.showInputBox', { prompt: 'p' });
    t.reg.forget(manifest.id);
    expect(await asked).toEqual({ ok: true, value: null });
    const again = t.call('window.showInputBox', { prompt: 'p' });
    t.abort.abort();
    expect(await again).toEqual({ ok: true, value: null });
    expect(t.reg.snapshot().prompts).toEqual([]);
  });

  it('@security grants only a declared optional permission, and only on "allow"', async () => {
    const t = setup();
    expect(await t.code('permissions.request', { capability: 'items.delete' })).toBe(
      'CAPABILITY_MISSING',
    );
    const asked = t.call('permissions.request', { capability: 'notifications.show' });
    t.reg.answer(t.reg.snapshot().prompts[0]?.promptId ?? '', null);
    expect(await asked).toEqual({ ok: true, value: { granted: false } });
    expect(t.granted).toEqual([]);
  });
});
