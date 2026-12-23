import type { IpcResult } from '../ipc/define.js';
import type { GmailSettings } from '../ipc/gmail.js';
import type { GmailController } from './gmail.js';

/** The Gmail tab's requests, answered by the main process. */
export async function handleGmailIpc(
  gmail: GmailController,
  channel: string,
  raw: unknown,
): Promise<IpcResult<unknown>> {
  const value = (v: unknown): IpcResult<unknown> => ({ ok: true, value: v });
  const keys = (raw as { keys?: string[] } | undefined)?.keys;
  try {
    switch (channel) {
      case 'gmail.state':
        return value(await gmail.state());
      case 'gmail.connect':
        return value(await gmail.connect());
      case 'gmail.cancelConnect':
        gmail.cancelConnect();
        return value({});
      case 'gmail.disconnect':
        return value(await gmail.disconnect());
      case 'gmail.configure':
        return value(await gmail.configure((raw as { patch: GmailSettings }).patch));
      case 'gmail.syncNow':
        return value(await gmail.syncNow());
      case 'gmail.suggestions':
        return value(await gmail.suggestions());
      case 'gmail.accept':
        return value(await gmail.accept(keys));
      case 'gmail.dismiss':
        return value(await gmail.dismiss(keys));
      default:
        return { ok: false, error: { code: 'NOT_FOUND', message: `Unknown request ${channel}.` } };
    }
  } catch (e) {
    return {
      ok: false,
      error: { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) },
    };
  }
}
