import { err } from '@synqroy/core';
import { contract } from '../ipc/contract.js';
import { findMethod, type IpcResult } from '../ipc/define.js';
import type { Handler } from './handlers.js';

/** Validates `raw` against the contract, runs the handler, and never throws. */
export function handleCall(
  handlers: Readonly<Record<string, Handler>>,
  channel: string,
  raw: unknown,
  log: (msg: string, e: unknown) => void = () => undefined,
): IpcResult<unknown> {
  const def = findMethod(contract, channel);
  const handler = Object.hasOwn(handlers, channel) ? handlers[channel] : undefined;
  if (def === undefined || handler === undefined) {
    return err({ code: 'IPC_FORBIDDEN', message: 'Unknown method.' });
  }
  const parsed = def.params.safeParse(raw ?? {});
  if (!parsed.success) {
    return err({
      code: 'IPC_INVALID_PARAMS',
      message: parsed.error.issues[0]?.message ?? 'Invalid parameters.',
      details: parsed.error.issues
        .slice(0, 5)
        .map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  try {
    return handler(parsed.data as never);
  } catch (e) {
    log(`handler ${channel} failed`, e);
    // Which call failed and why, so that a report can say more than "something went wrong".
    const cause = (e instanceof Error ? e.message : String(e)).slice(0, 160);
    return err({
      code: 'INTERNAL',
      message: `Something went wrong (${channel}: ${cause}). Your data was not changed.`,
      details: [{ path: channel, message: cause }],
    });
  }
}
