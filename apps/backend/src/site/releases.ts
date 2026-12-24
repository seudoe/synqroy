/**
 * The download page. A release is a file put in the releases folder; a platform with no file there
 * says "Coming soon", so the page never offers a download that does not exist.
 */
import { html } from 'hono/html';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PRODUCT, sitePage, type Part } from './layout.js';

export interface ReleaseFile {
  readonly name: string;
  readonly bytes: number;
  readonly modified: number;
  /** Set when the file is hosted elsewhere; without it, this server sends the file. */
  readonly url?: string;
}

const PLATFORMS = [
  {
    id: 'windows',
    name: 'Windows',
    note: 'Windows 10 and 11, 64-bit. Installs for you only; no admin rights needed.',
    files: [['.exe', 'Installer (.exe)']],
  },
  {
    id: 'mac',
    name: 'macOS',
    note: 'Open the disk image and drag Synqroy to Applications.',
    files: [['.dmg', 'Disk image (.dmg)']],
  },
  {
    id: 'linux',
    name: 'Linux',
    note: 'AppImage: make it executable and run it. Debian and Ubuntu: install the .deb.',
    files: [
      ['.appimage', 'AppImage'],
      ['.deb', 'Debian package (.deb)'],
    ],
  },
  {
    id: 'android',
    name: 'Android',
    note: 'The phone app is in the works.',
    files: [['.apk', 'APK']],
  },
  {
    id: 'ios',
    name: 'iPhone and iPad',
    note: 'The phone app is in the works. iOS installs through TestFlight or the App Store.',
    files: [['.ipa', 'IPA']],
  },
] as const;

const EXTENSIONS: readonly string[] = PLATFORMS.flatMap((p) => p.files.map(([ext]) => ext));

/** The release files in a folder, newest first. */
export function listReleases(dir: string): ReleaseFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext)))
    .flatMap((name) => {
      const info = statSync(join(dir, name));
      return info.isFile() ? [{ name, bytes: info.size, modified: info.mtimeMs }] : [];
    })
    .sort((a, b) => b.modified - a.modified);
}

/** The version in an installer's name, such as 0.6.3 in Synqroy-0.6.3-win-x64.exe. */
const versionOf = (name: string): string | null => /(\d+\.\d+\.\d+)/.exec(name)?.[1] ?? null;

const size = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`;

export const downloadPage = (releases: readonly ReleaseFile[]): Part => {
  const newest = (ext: string): ReleaseFile | undefined =>
    releases.find((r) => r.name.toLowerCase().endsWith(ext));
  const button = (ext: string, label: string): Part => {
    const file = newest(ext);
    return file === undefined
      ? html`<span class="btn" aria-disabled="true">${label}: coming soon</span>`
      : html`<a
          class="btn primary"
          href="${file.url ?? `/download/${encodeURIComponent(file.name)}`}"
          download
          >${[label, versionOf(file.name) === null ? null : `v${versionOf(file.name) ?? ''}`, file.bytes > 0 ? size(file.bytes) : null].filter((x) => x !== null).join(' · ')}</a
        >`;
  };
  return sitePage({
    title: `Download ${PRODUCT}`,
    description: `${PRODUCT} for Windows, macOS and Linux, or in your browser.`,
    section: 'download',
    body: html`<div class="page">
      <div class="wrap">
        <h1>Download ${PRODUCT}</h1>
        <p class="lede">
          The desktop app is free of accounts until you want one. Or skip installing and use the web
          app.
        </p>
        <div class="platforms">
          ${PLATFORMS.map(
            (p) =>
              html`<section class="platform" data-platform="${p.id}">
                <h2>${p.name}<span class="yours">This device</span></h2>
                <p>${p.note}</p>
                <div class="files">${p.files.map(([ext, label]) => button(ext, label))}</div>
              </section>`,
          )}
          <section class="platform">
            <h2>Web</h2>
            <p>Any modern browser. Your calendar is stored in that browser.</p>
            <div class="files"><a class="btn" href="/user/login">Log in to the web app</a></div>
          </section>
        </div>
      </div>
    </div>`,
  });
};
