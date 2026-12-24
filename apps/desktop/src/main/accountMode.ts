import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Which account this computer is using (docs/accounts-plan.md). Each account is a profile folder,
 * `userData/profiles/<name>`: `local` is the local account, `remote` is this computer's copy of the
 * real account, and `gate` is an empty profile the app runs on while it waits for a choice.
 *
 * Folders cannot be moved or deleted while their database is open, so a change is written down as a
 * pending operation and carried out at the next start, before anything is opened.
 */
export type AccountMode = 'none' | 'local' | 'remote';

/** What can be asked for; each is carried out at the next start. */
export type DeviceOp =
  /** Use the local account (the empty profile used while choosing is thrown away). */
  | 'useLocal'
  /** The sign-in on the waiting profile worked: it becomes the remote account's copy. */
  | 'adoptGate'
  /** Sign out of the remote account and delete this computer's copy of it. */
  | 'removeRemote'
  /** Sign out of the remote account and keep its copy as the local account (replacing the old one). */
  | 'remoteToLocal'
  /** Offer the local account's data to a remote account: copy it to the waiting profile. */
  | 'localToGate';

interface ModeFile {
  readonly mode?: 'local' | 'remote';
  readonly pending?: DeviceOp;
}

const FILE = 'mode.json';
/** Sign-ins belong to the remote account; a local account must not keep any. */
const SIGN_IN_FILES = ['account.json', 'google.json', 'gmail.json'];

const profiles = (userData: string): string => join(userData, 'profiles');
const at = (userData: string, name: string): string => join(profiles(userData), name);
const remove = (path: string): void => {
  rmSync(path, { recursive: true, force: true, maxRetries: 5 });
};

function read(userData: string): ModeFile | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(userData, FILE), 'utf8')) as ModeFile;
    const mode = raw.mode === 'local' || raw.mode === 'remote' ? raw.mode : undefined;
    return {
      ...(mode === undefined ? {} : { mode }),
      ...(raw.pending === undefined ? {} : { pending: raw.pending }),
    };
  } catch {
    return undefined;
  }
}

function write(userData: string, file: ModeFile): void {
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(userData, FILE), JSON.stringify(file), 'utf8');
}

/** Writes the operation down; the caller then restarts the app. */
export function requestOp(userData: string, op: DeviceOp): void {
  write(userData, { ...(read(userData) ?? {}), pending: op });
}

/** The earlier versions kept one profile, `default`: keep what is worth keeping. */
function upgrade(userData: string, today: string): ModeFile | undefined {
  const old = at(userData, 'default');
  if (!existsSync(old)) return undefined;
  if (existsSync(join(old, 'account.json'))) {
    // Signed in: it is only a copy of what the server holds. Kept aside, never deleted.
    renameSync(old, at(userData, `default.backup-${today}`));
    return {};
  }
  renameSync(old, at(userData, 'local'));
  return { mode: 'local' };
}

function carryOut(userData: string, op: DeviceOp): ModeFile {
  const local = at(userData, 'local');
  const remote = at(userData, 'remote');
  const gate = at(userData, 'gate');
  switch (op) {
    case 'useLocal':
      remove(gate);
      return { mode: 'local' };
    case 'adoptGate':
      // Never delete the copy unless there is a signed-in one to take its place.
      if (existsSync(gate)) {
        remove(remote);
        renameSync(gate, remote);
      }
      return { mode: 'remote' };
    case 'removeRemote':
      remove(remote);
      return existsSync(local) ? { mode: 'local' } : {};
    case 'remoteToLocal':
      remove(local);
      if (existsSync(remote)) renameSync(remote, local);
      for (const name of SIGN_IN_FILES) remove(join(local, name));
      return { mode: 'local' };
    case 'localToGate':
      remove(gate);
      if (existsSync(local)) cpSync(local, gate, { recursive: true });
      // Choosing happens again; the local account is untouched until the person decides.
      return {};
  }
}

export interface Prepared {
  readonly mode: AccountMode;
  /** The profile folder name to run on. */
  readonly profile: string;
}

/** Called once at start, before any database is opened. */
export function prepareProfiles(
  userData: string,
  today = new Date().toISOString().slice(0, 10),
): Prepared {
  let file = read(userData);
  if (file === undefined) {
    file = upgrade(userData, today) ?? {};
    write(userData, file);
  }
  if (file.pending !== undefined) {
    file = carryOut(userData, file.pending);
    write(userData, file);
  }
  const mode: AccountMode =
    file.mode === 'remote' && !existsSync(at(userData, 'remote')) ? 'none' : (file.mode ?? 'none');
  return { mode, profile: mode === 'none' ? 'gate' : mode };
}

/** Whether the local account already holds data (a folder with a database in it). */
export const localExists = (userData: string): boolean =>
  existsSync(join(at(userData, 'local'), 'synqroy.db'));
