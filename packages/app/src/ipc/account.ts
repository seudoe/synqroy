/** What the desktop app can be asked to do with its accounts; each happens at the next start. */
export type DeviceOp = 'useLocal' | 'adoptGate' | 'removeRemote' | 'remoteToLocal' | 'localToGate';

/** Desktop only: which account this computer is using. */
export interface DeviceState {
  /** `none`: nothing chosen yet, the welcome window is up. */
  readonly mode: 'none' | 'local' | 'remote';
  /** The local account already holds data. */
  readonly localExists: boolean;
  /** While choosing what to do with local data: the account has nothing yet (`null`: not known). */
  readonly remoteEmpty: boolean | null;
}

/** What the account screen shows. Shared by main (which produces it) and the renderer. */
export interface AccountState {
  readonly device?: DeviceState | undefined;
  readonly phase: 'signedOut' | 'signingIn' | 'choose' | 'signedIn';
  readonly server: string;
  readonly email: string | null;
  readonly lastSyncAt: number | null;
  readonly syncing: boolean;
  readonly error: string | null;
  readonly pending: number;
  readonly conflicts: number;
  readonly problems: number;
}

export interface SyncProblems {
  readonly conflicts: readonly {
    id: string;
    type: string;
    title: string;
    field: string;
    kept: unknown;
    lost: unknown;
    at: string;
  }[];
  readonly problems: readonly { id: string; kind: string; message: string; at: string }[];
}

export interface AccountDevices {
  readonly current: string;
  readonly devices: readonly {
    id: string;
    name: string;
    platform: string;
    lastSeenAt: number;
  }[];
}

export interface OtherExtension {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}
