/** What the Gmail tab shows and may change. */
export interface GmailSettings {
  enabled?: boolean;
  categories?: Partial<Record<'primary' | 'updates' | 'forums' | 'social' | 'promotions', boolean>>;
  read?: Partial<Record<'invites' | 'bookings' | 'ai', boolean>>;
  approval?: 'ai' | 'all' | 'none';
  blocked?: string[];
  backDays?: 0 | 7 | 30;
}

export interface GmailNotice {
  /** Grows with each run, so a window shows each one once. */
  readonly id: number;
  /** Epoch milliseconds when it ended. */
  readonly at: number;
  readonly ok: boolean;
  /** In words for the person: what was found, or why it did not work. */
  readonly text: string;
  /** Events that went into the calendar in that run. */
  readonly added: number;
  /** Events that wait for a yes. */
  readonly queued: number;
}

export interface GmailSuggestion {
  readonly key: string;
  readonly title: string;
  readonly when: string;
  readonly from: string;
  readonly subject: string;
  readonly source: 'invite' | 'markup' | 'ai';
  readonly notes: readonly string[];
  /** A link to the message in Gmail. */
  readonly link: string;
}

export interface GmailState {
  /** Signed in to Google for mail. */
  readonly connected: boolean;
  /** The browser is open for Google's sign-in. */
  readonly connecting: boolean;
  readonly account: string;
  /** Reading is switched on (it is off after connecting until the person turns it on). */
  readonly enabled: boolean;
  readonly categories: Readonly<
    Record<'primary' | 'updates' | 'forums' | 'social' | 'promotions', boolean>
  >;
  readonly read: Readonly<Record<'invites' | 'bookings' | 'ai', boolean>>;
  readonly approval: 'ai' | 'all' | 'none';
  readonly blocked: readonly string[];
  readonly backDays: 0 | 7 | 30;
  readonly syncing: boolean;
  /** When the last check finished, as an ISO time; empty before the first. */
  readonly lastSync: string;
  /** Why the last check did not finish, in words for the person; empty when it did. */
  readonly lastError: string;
  /** Events put in the calendar so far. */
  readonly added: number;
  /** Events that wait for a yes. */
  readonly waiting: number;
  /** The AI cannot be used until the person signs in to Synqroy. */
  readonly needsAccount: boolean;
  readonly notice: GmailNotice | null;
}
