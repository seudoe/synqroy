/** The installers attached to the newest GitHub release of a public repository. */
import { readFileSync } from 'node:fs';
import { log } from '../log.js';
import type { ReleaseFile } from './releases.js';

type Get = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

/** GitHub allows 60 anonymous requests an hour, so an answer is kept for a while. */
const KEEP_MS = 5 * 60_000;

interface Asset {
  readonly name?: unknown;
  readonly size?: unknown;
  readonly updated_at?: unknown;
  readonly browser_download_url?: unknown;
}

function filesIn(body: unknown): ReleaseFile[] {
  const assets = (body as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) return [];
  return (assets as Asset[]).flatMap((a) =>
    typeof a.name === 'string' &&
    typeof a.size === 'number' &&
    typeof a.browser_download_url === 'string' &&
    a.browser_download_url.startsWith('https://github.com/')
      ? [
          {
            name: a.name,
            bytes: a.size,
            modified: Date.parse(String(a.updated_at)) || 0,
            url: a.browser_download_url,
          },
        ]
      : [],
  );
}

/** The desktop app's version, read from its package.json; null when it cannot be read. */
export function desktopVersion(packageJson: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(packageJson, 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The Windows installer of a given desktop version, at the address the release workflow gives it,
 * so the page can link straight to the file even when GitHub's API cannot be asked (it limits
 * anonymous requests, and a host shared with many others can use them up). Its size is unknown.
 */
export function windowsInstaller(repo: string, version: string): ReleaseFile {
  const name = `Synqroy-${version}-win-x64.exe`;
  return {
    name,
    bytes: 0,
    modified: 0,
    url: `https://github.com/${repo}/releases/download/v${version}/${name}`,
  };
}

/** Adds the installer named by `fallback` when the list has no Windows installer of its own. */
export function withInstaller(
  list: () => Promise<readonly ReleaseFile[]>,
  fallback: ReleaseFile | null,
): () => Promise<readonly ReleaseFile[]> {
  return async () => {
    const files = await list();
    const has = files.some((f) => f.name.toLowerCase().endsWith('.exe'));
    return has || fallback === null ? files : [...files, fallback];
  };
}

/** When GitHub cannot be asked, the last answer is used. */
export function githubReleases(
  repo: string,
  now: () => number = Date.now,
  get: Get = fetch,
): () => Promise<readonly ReleaseFile[]> {
  let files: readonly ReleaseFile[] = [];
  let freshUntil = 0;
  return async () => {
    if (now() < freshUntil) return files;
    freshUntil = now() + KEEP_MS;
    try {
      const res = await get(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'download-page' },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) files = filesIn(await res.json());
      else log(`Releases: GitHub answered ${String(res.status)} for ${repo}.`);
    } catch (error) {
      log('Releases: could not reach GitHub.', error);
    }
    return files;
  };
}
