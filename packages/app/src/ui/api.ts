import type { ChangeBatchDto, SynqroyApi, IpcError, IpcResult } from '../ipc/index.js';

export interface AppEvent {
  readonly type:
    | 'open-item'
    | 'quick-add'
    | 'new-item'
    | 'navigate'
    | 'fatal'
    | 'notification'
    | 'update-ready'
    | 'account'
    | 'gcal'
    | 'gmail'
    | 'assistant'
    | 'voice-toggle'
    | 'ext-ui';
  readonly payload?: unknown;
}

/** `window.synqroy` as the preload defines it: the generated API plus subscriptions. */
export type Bridge = SynqroyApi & {
  readonly platform: string;
  onChange(cb: (batch: ChangeBatchDto) => void): () => void;
  onEvent(cb: (e: AppEvent) => void): () => void;
  /**
   * Set only where a view cannot be loaded from an address of its own (the web app): the page of a
   * view as one self-contained document, to be handed to `/ext-view.html`.
   */
  readonly viewDocument?: (extensionId: string, viewId: string) => Promise<string | null>;
};

declare global {
  interface Window {
    readonly synqroy: Bridge;
  }
}

export class ApiError extends Error {
  constructor(readonly error: IpcError) {
    super(error.message);
    this.name = 'ApiError';
  }
  get code(): IpcError['code'] {
    return this.error.code;
  }
}

/** Unwraps a Result into a value, or throws an `ApiError` TanStack Query can surface. */
export async function unwrap<T>(promise: Promise<IpcResult<T>>): Promise<T> {
  const r = await promise;
  if (!r.ok) throw new ApiError(r.error);
  return r.value;
}

export const api: Bridge = window.synqroy;
