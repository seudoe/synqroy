import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { dialog, ipcMain, shell, type IpcMainInvokeEvent, type BrowserWindow } from 'electron';
import { contract } from '@synqroy/app/ipc/contract';
import { findMethod, methodsOf, type IpcResult } from '@synqroy/app/ipc/define';
import { INTERNAL_DOMAINS, MAIN_DOMAINS } from '@synqroy/app/data/handlers';
import type { DataClient } from './dataClient.js';
import { isAppUrl, isSafeExternalUrl } from './security.js';

const forbidden = (): IpcResult<never> => ({
  ok: false,
  error: { code: 'IPC_FORBIDDEN', message: 'This request is not allowed.' },
});

export interface RouterDeps {
  readonly data: DataClient;
  readonly getWindow: () => BrowserWindow | undefined;
  /** The voice window, which may talk to the assistant and nothing else. */
  readonly getVoiceWindow: () => BrowserWindow | undefined;
  readonly extensions: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly account: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly assistant: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly capture: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly gcal: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly gmail: (channel: string, params: unknown) => Promise<IpcResult<unknown>>;
  readonly setTheme: (t: { background: string; foreground: string; dark: boolean }) => void;
}

/** True only for the main window's own top frame on the app origin. */
export function senderAllowed(event: IpcMainInvokeEvent, win: BrowserWindow | undefined): boolean {
  if (win === undefined || win.isDestroyed()) return false;
  const frame = event.senderFrame;
  return (
    event.sender.id === win.webContents.id &&
    frame !== null &&
    frame === event.sender.mainFrame &&
    isAppUrl(frame.url)
  );
}

/** Registers one handler per contract method: verify sender → validate → route. */
export function registerRouter(deps: RouterDeps): void {
  for (const { domain, channel } of methodsOf(contract)) {
    if (INTERNAL_DOMAINS.has(domain)) continue;
    ipcMain.handle(channel, async (event, raw: unknown): Promise<IpcResult<unknown>> => {
      const allowed =
        senderAllowed(event, deps.getWindow()) ||
        (domain === 'assistant' && senderAllowed(event, deps.getVoiceWindow()));
      if (!allowed) return forbidden();
      const def = findMethod(contract, channel);
      if (def === undefined) return forbidden();
      const parsed = def.params.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: {
            code: 'IPC_INVALID_PARAMS',
            message: parsed.error.issues[0]?.message ?? 'Invalid parameters.',
          },
        };
      }
      if (!MAIN_DOMAINS.has(domain)) return deps.data.call(channel, parsed.data);
      if (domain === 'extensions') return deps.extensions(channel, parsed.data);
      if (domain === 'account') return deps.account(channel, parsed.data);
      if (domain === 'assistant') return deps.assistant(channel, parsed.data);
      if (domain === 'capture') return deps.capture(channel, parsed.data);
      if (domain === 'gcal') return deps.gcal(channel, parsed.data);
      if (domain === 'gmail') return deps.gmail(channel, parsed.data);
      if (channel === 'shell.openExternal') {
        const url = (parsed.data as { url: string }).url;
        if (!isSafeExternalUrl(url)) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_FAILED',
              message: 'Only http and https links can be opened.',
            },
          };
        }
        await shell.openExternal(url);
        return { ok: true, value: {} };
      }
      if (channel === 'shell.saveTextFile') {
        const p = parsed.data as { defaultName: string; content: string };
        const win = deps.getWindow();
        const opts = { defaultPath: basename(p.defaultName) };
        const res =
          win === undefined
            ? await dialog.showSaveDialog(opts)
            : await dialog.showSaveDialog(win, opts);
        if (res.canceled || res.filePath === '') return { ok: true, value: { saved: false } };
        await writeFile(res.filePath, p.content, 'utf8');
        return { ok: true, value: { saved: true } };
      }
      if (channel === 'shell.openTextFile') {
        const p = parsed.data as { extensions: string[] };
        const win = deps.getWindow();
        const opts = {
          properties: ['openFile' as const],
          filters: [{ name: 'Synqroy', extensions: p.extensions }],
        };
        const res =
          win === undefined
            ? await dialog.showOpenDialog(opts)
            : await dialog.showOpenDialog(win, opts);
        const file = res.filePaths[0];
        if (res.canceled || file === undefined) return { ok: true, value: { content: null } };
        if ((await stat(file)).size > 50_000_000) {
          return {
            ok: false,
            error: { code: 'VALIDATION_FAILED', message: 'The file is larger than 50 MB.' },
          };
        }
        return { ok: true, value: { content: await readFile(file, 'utf8') } };
      }
      if (channel === 'window.setTheme') {
        deps.setTheme(parsed.data as { background: string; foreground: string; dark: boolean });
        return { ok: true, value: {} };
      }
      return forbidden();
    });
  }
}
