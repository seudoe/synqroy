import type { IpcResult } from '../ipc/define.js';
import type { GcalSettings } from '../ipc/gcal.js';
import type { GcalController } from './gcal.js';

/** The Google Calendar tab's requests, answered by the main process. */
export async function handleGcalIpc(
  gcal: GcalController,
  channel: string,
  raw: unknown,
): Promise<IpcResult<unknown>> {
  const value = (v: unknown): IpcResult<unknown> => ({ ok: true, value: v });
  try {
    switch (channel) {
      case 'gcal.state':
        return value(await gcal.state());
      case 'gcal.connect':
        return value(await gcal.connect());
      case 'gcal.cancelConnect':
        gcal.cancelConnect();
        return value({});
      case 'gcal.disconnect':
        return value(await gcal.disconnect());
      case 'gcal.configure':
        return value(await gcal.configure((raw as { patch: GcalSettings }).patch));
      case 'gcal.syncNow':
        return value(await gcal.syncNow());
      case 'gcal.duplicates':
        return value(await gcal.duplicates());
      case 'gcal.removeDuplicates':
        return value(await gcal.removeDuplicates());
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
