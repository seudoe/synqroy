/** What the Google Calendar tab shows and may change. */
export interface GcalCalendar {
  readonly id: string;
  readonly name: string;
  readonly primary: boolean;
  readonly zone: string;
}

export interface GcalState {
  /** Signed in to Google. */
  readonly connected: boolean;
  /** The browser is open for Google's sign-in. */
  readonly connecting: boolean;
  readonly account: string;
  /** Syncing is switched on (it is off after connecting until the person turns it on). */
  readonly enabled: boolean;
  readonly calendarId: string;
  readonly calendars: readonly GcalCalendar[];
  readonly mode: 'all' | 'only';
  readonly folders: readonly string[];
  readonly syncing: boolean;
  /** When the last run finished, as an ISO time; empty before the first. */
  readonly lastSync: string;
  /** Why the last run did not finish, in words for the person; empty when it did. */
  readonly lastError: string;
  /** Events matched with Google's. */
  readonly linked: number;
  /** Changes waiting to go to Google. */
  readonly toSend: number;
  readonly toRemove: number;
  /** How the last run to report ended: a small toast shows it once. `null` until one has. */
  readonly notice: GcalNotice | null;
}

export interface GcalNotice {
  /** Grows with each run, so a window shows each one once. */
  readonly id: number;
  /** Epoch milliseconds when it ended. */
  readonly at: number;
  readonly ok: boolean;
  /** Why it failed, in words for the person; empty when it worked. */
  readonly text: string;
}

export interface GcalSettings {
  enabled?: boolean;
  calendarId?: string;
  mode?: 'all' | 'only';
  folders?: string[];
}
