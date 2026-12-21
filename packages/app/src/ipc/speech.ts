/** Speech to text on this computer: what a window can ask of it. */

export type SpeechState = 'ready' | 'missing' | 'downloading' | 'unsupported' | 'failed';

export interface SpeechStatus {
  readonly state: SpeechState;
  /** How much of the one-time download is done, while it is going on. */
  readonly percent?: number | undefined;
}

/**
 * Sound goes in as 16 kHz mono 16-bit samples (base64); the words so far come back. A session is
 * one thing being said.
 */
export interface SpeechLink {
  /** `prepare` starts the one-time download when the model is not there yet. */
  status(prepare: boolean): Promise<SpeechStatus>;
  /** Null when speech cannot be taken on this computer right now. */
  open(): Promise<string | null>;
  feed(id: string, pcm: string): Promise<string>;
  /** The words, or nothing at all when `keep` is false. */
  close(id: string, keep: boolean): Promise<string>;
}
