import type { DeviceOp } from '../ipc/account.js';
import type { IpcResult } from '../ipc/define.js';
import type { AccountController } from './account.js';

/** Offers a file to the person; false when they cancel. */
export type SaveFile = (name: string, content: string) => Promise<boolean>;

async function answer(
  account: AccountController,
  channel: string,
  params: never,
  saveFile: SaveFile,
  installed: () => Parameters<AccountController['otherExtensions']>[0],
): Promise<unknown> {
  const p = params as {
    server: string;
    mode: 'merge' | 'replace' | 'overwrite' | 'later';
    op: DeviceOp;
    id: string;
    wipe: boolean;
    confirmEmail: string;
    layout: unknown;
  };
  switch (channel) {
    case 'account.state':
      return account.state();
    case 'account.signIn':
      await account.signIn(p.server);
      return {};
    case 'account.cancelSignIn':
      account.cancelSignIn();
      return {};
    case 'account.choose':
      await account.choose(p.mode);
      return {};
    case 'account.device':
      await account.device(p.op);
      return {};
    case 'account.signOut':
      await account.signOut();
      return {};
    case 'account.syncNow':
      await account.syncNow();
      return {};
    case 'account.issues':
      return account.issues();
    case 'account.dismiss':
      await account.dismiss(p.id);
      return {};
    case 'account.dismissAll':
      await account.dismissAll();
      return {};
    case 'account.devices':
      return account.devices();
    case 'account.extensions':
      return account.otherExtensions(installed());
    case 'account.removeDevice':
      await account.removeDevice(p.id, p.wipe);
      return {};
    case 'account.layoutGet': {
      const server = account.api();
      return server === undefined
        ? { signedIn: false, rev: 0, layout: null }
        : { signedIn: true, ...(await server.layoutGet()) };
    }
    case 'account.layoutPut': {
      const server = account.api();
      if (server === undefined) throw new Error('Sign in to keep the layout on your account.');
      return await server.layoutPut(p.layout);
    }
    case 'account.exportData':
      return { saved: await saveFile('synqroy-account.json', await account.exportAccount()) };
    case 'account.deleteAccount':
      await account.deleteAccount(p.confirmEmail);
      return {};
    default:
      throw new Error('Unknown request.');
  }
}

export async function handleAccountIpc(
  account: AccountController,
  channel: string,
  params: unknown,
  saveFile: SaveFile,
  installed: () => Parameters<AccountController['otherExtensions']>[0],
): Promise<IpcResult<unknown>> {
  try {
    return {
      ok: true,
      value: await answer(account, channel, params as never, saveFile, installed),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, error: { code: 'VALIDATION_FAILED', message } };
  }
}
