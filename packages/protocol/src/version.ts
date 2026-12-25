/** The extension API version (SemVer). Minor = additive, major = breaking (prompt 06 §3.6). */
export const API_VERSION = '1.2.0';

/** Majors the host speaks: the current one and the previous one through `compat/` adapters. */
export const SUPPORTED_MAJORS: readonly number[] = [1];

/** Envelope version carried in every message (`v`). An unknown `v` closes the channel. */
export const ENVELOPE_VERSION = 1;

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemVer(text: string): SemVer | undefined {
  const m = SEMVER.exec(text);
  if (m === null) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4],
  };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === undefined) return 1;
  if (b.prerelease === undefined) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/**
 * A deliberately small range grammar: space-separated comparators (`>=1.2.0 <2.0.0`), `^x.y.z`,
 * `~x.y.z`, `x.y.z`, `*`. Enough for `engines`; no `||`, no x-ranges.
 */
export function satisfies(version: string, range: string): boolean {
  const v = parseSemVer(version);
  if (v === undefined) return false;
  const parts = range.trim().split(/\s+/);
  if (parts.length === 0 || parts.every((p) => p === '')) return false;
  return parts.every((part) => comparatorHolds(v, part));
}

export function isValidRange(range: string): boolean {
  const parts = range.trim().split(/\s+/);
  return parts.length > 0 && parts.every((p) => p === '*' || parseComparator(p) !== undefined);
}

interface Comparator {
  readonly op: '>=' | '>' | '<=' | '<' | '=' | '^' | '~';
  readonly v: SemVer;
}

function parseComparator(part: string): Comparator | undefined {
  const m = /^(>=|<=|>|<|\^|~|=)?(.+)$/.exec(part);
  if (m === null) return undefined;
  const v = parseSemVer(m[2] ?? '');
  if (v === undefined) return undefined;
  return { op: (m[1] ?? '=') as Comparator['op'], v };
}

function comparatorHolds(v: SemVer, part: string): boolean {
  if (part === '*') return true;
  const c = parseComparator(part);
  if (c === undefined) return false;
  const cmp = compareSemVer(v, c.v);
  switch (c.op) {
    case '>=':
      return cmp >= 0;
    case '>':
      return cmp > 0;
    case '<=':
      return cmp <= 0;
    case '<':
      return cmp < 0;
    case '=':
      return cmp === 0;
    case '~':
      return cmp >= 0 && v.major === c.v.major && v.minor === c.v.minor;
    case '^':
      if (cmp < 0) return false;
      if (c.v.major > 0) return v.major === c.v.major;
      if (c.v.minor > 0) return v.major === 0 && v.minor === c.v.minor;
      return v.major === 0 && v.minor === 0 && v.patch === c.v.patch;
  }
}
