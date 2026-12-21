/** What passes between the capture windows, the main process and the settings (prompt 10). */
import type { CaptureDraft } from '@synqroy/core';
import type { SpeechLink } from './ipc/speech.js';

export type CaptureSource = 'screen' | 'clipboard' | 'file' | 'text';

/** Something found, checked against the calendar. */
export interface ReviewEntry {
  readonly title: string;
  readonly type: CaptureDraft['semanticType'];
  readonly when: string;
  readonly notes: readonly string[];
  readonly directoryId: string | null;
  /** A folder that was asked for and does not exist yet. */
  readonly createPath?: string;
  /** Title and date of what looks like the same thing. */
  readonly duplicate?: string;
  /** Why it cannot be added. */
  readonly invalid?: string;
  readonly draft?: CaptureDraft;
  readonly sourceText?: string;
}

export interface CardRow extends Omit<ReviewEntry, 'draft'> {
  readonly id: string;
  readonly createChosen: boolean;
  readonly priority?: CaptureDraft['priority'];
  readonly status: 'open' | 'added' | 'skipped' | 'undone';
  readonly error?: string;
}

export type CardAction = 'retry' | 'signIn' | 'keep' | 'recapture' | 'instruct';

export interface CardSection {
  readonly id: string;
  readonly source: CaptureSource;
  readonly state: 'reading' | 'results' | 'nothing' | 'error';
  readonly rows: readonly CardRow[];
  readonly message?: string;
  readonly actions: readonly CardAction[];
}

export interface FolderOption {
  readonly id: string;
  readonly path: string;
}

export interface CardView {
  readonly sections: readonly CardSection[];
  readonly folders: readonly FolderOption[];
}

export type CardCommand =
  | { readonly kind: 'add' | 'skip' | 'undo'; readonly section: string; readonly row: string }
  | { readonly kind: 'addAll' | 'skipAll' | 'dismiss'; readonly section: string }
  | {
      readonly kind: 'priority';
      readonly section: string;
      readonly row: string;
      readonly value: CaptureDraft['priority'];
    }
  | {
      readonly kind: 'title';
      readonly section: string;
      readonly row: string;
      readonly value: string;
    }
  | {
      readonly kind: 'folder';
      readonly section: string;
      readonly row: string;
      readonly value: string | null;
    }
  | {
      readonly kind: 'action';
      readonly section: string;
      readonly action: CardAction;
      readonly instruction?: string;
    }
  | { readonly kind: 'close'; readonly confirmed?: boolean };

/** A rectangle as fractions of the picture, so it survives any scaling on screen. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface OverlayInit {
  /** The frozen screen, or the picture to check before sending. */
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly mode: 'screen' | 'preview';
  readonly provider: string | null;
  /** Whether speech can be taken and written down. */
  readonly voice: boolean;
}

export type OverlayResult =
  | {
      readonly kind: 'send';
      readonly area: Box;
      readonly redactions: readonly Box[];
      readonly instruction?: string;
      /** What was said while choosing: base64 WebM. */
      readonly audio?: string;
      /** What was said, already written down on this computer. */
      readonly spoken?: string;
    }
  | { readonly kind: 'cancel' };

export interface CaptureSettings {
  readonly shortcut: string;
  readonly defaultDirectoryId: string | null;
  readonly cardCorner: 'bottom-right' | 'top-right';
}

export interface HistoryEntry {
  readonly at: string;
  readonly source: CaptureSource;
  readonly found: number;
  readonly added: number;
  readonly outcome: string;
}

export interface CaptureState {
  readonly settings: CaptureSettings;
  /** The operating system refused the shortcut. */
  readonly shortcutTaken: boolean;
  readonly history: readonly HistoryEntry[];
  readonly queued: readonly {
    readonly id: string;
    readonly at: string;
    readonly source: CaptureSource;
  }[];
  readonly folders: readonly FolderOption[];
}

export type CaptureWindowInit =
  | { readonly role: 'overlay'; readonly overlay: OverlayInit }
  | { readonly role: 'card'; readonly view: CardView };

/** `window.synqroyCapture`, as the capture preload defines it. */
export interface CaptureBridge {
  init(): Promise<CaptureWindowInit | null>;
  /** The overlay's picture is on screen: the window can be shown. */
  ready(): Promise<void>;
  done(result: OverlayResult): Promise<void>;
  /** The words in speech still going on (base64 WebM). Rejects when they cannot be had. */
  hear(audio: string): Promise<string>;
  /** Speech on this computer, when it is there. */
  speech: SpeechLink;
  command(command: CardCommand): Promise<{ confirm?: number }>;
  resize(height: number): Promise<void>;
  onView(cb: (view: CardView) => void): void;
  onConfirm(cb: (waiting: number) => void): void;
}
