/**
 * Whether an extension fits this app: its manifest names the extension API it was written for and
 * the platform compatibility it needs (`engines`). Used where one is installed, switched on, or
 * shown in the marketplace, so nobody gets an extension that cannot run here.
 */
import { EXT_COMPAT_VERSION } from '@synqroy/host/config';
import { API_VERSION, compareSemVer, parseSemVer, satisfies } from '@synqroy/protocol';

export interface Engines {
  readonly synqroy: string;
  readonly api: string;
}

/** What a range asks for at least: its first version, or null when it is not a plain range. */
const floorOf = (range: string): string | null => /(\d+\.\d+\.\d+)/.exec(range)?.[1] ?? null;

/** Why the extension cannot run in this app, or null when it can (or nothing is known). */
export function incompatibility(
  engines: Engines | undefined,
): 'newer-app' | 'older-extension' | null {
  if (engines === undefined) return null;
  const fits =
    satisfies(API_VERSION, engines.api) && satisfies(EXT_COMPAT_VERSION, engines.synqroy);
  if (fits) return null;
  // Asked for something newer than this app has, or was written for an API that is gone.
  for (const [have, range] of [
    [API_VERSION, engines.api],
    [EXT_COMPAT_VERSION, engines.synqroy],
  ] as const) {
    const floor = floorOf(range);
    const a = parseSemVer(have);
    const b = floor === null ? undefined : parseSemVer(floor);
    if (a !== undefined && b !== undefined && compareSemVer(b, a) > 0) return 'newer-app';
  }
  return 'older-extension';
}
