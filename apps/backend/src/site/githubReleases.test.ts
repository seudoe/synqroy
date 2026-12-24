import { describe, expect, it } from 'vitest';
import { githubReleases, windowsInstaller, withInstaller } from './githubReleases.js';
import { downloadPage } from './releases.js';

const url = 'https://github.com/o/r/releases/download/v1/Synqroy-1.0.0-win-x64.exe';
const answer = {
  ok: true,
  status: 200,
  json: () =>
    Promise.resolve({
      assets: [
        { name: 'Synqroy-1.0.0-win-x64.exe', size: 2_097_152, browser_download_url: url },
        { name: 'elsewhere.exe', size: 1, browser_download_url: 'https://example.com/x.exe' },
      ],
    }),
};

describe('installers from GitHub releases', () => {
  it('links the download page to the newest release', async () => {
    const files = await githubReleases('o/r', Date.now, () => Promise.resolve(answer))();
    expect(files.map((f) => f.url)).toEqual([url]);
    expect(String(await downloadPage(files))).toContain(`href="${url}"`);
  });

  it('asks again only after a while, and keeps the last answer when GitHub fails', async () => {
    let now = 1;
    let calls = 0;
    const list = githubReleases(
      'o/r',
      () => now,
      () => {
        calls++;
        if (calls === 1) return Promise.resolve(answer);
        if (calls === 2) return Promise.reject(new Error('offline'));
        return Promise.resolve({ ...answer, ok: false, status: 403 });
      },
    );
    expect(await list()).toHaveLength(1);
    await list();
    expect(calls).toBe(1);
    now += 6 * 60_000;
    expect(await list()).toHaveLength(1);
    now += 6 * 60_000;
    expect(await list()).toHaveLength(1);
    expect(calls).toBe(3);
  });

  it('links straight to the installer of the desktop version when GitHub cannot be asked', async () => {
    const down = () => Promise.reject(new Error('offline'));
    const list = withInstaller(
      githubReleases('o/r', Date.now, down),
      windowsInstaller('o/r', '0.6.3'),
    );
    const files = await list();
    expect(files.map((f) => f.url)).toEqual([
      'https://github.com/o/r/releases/download/v0.6.3/Synqroy-0.6.3-win-x64.exe',
    ]);
    const page = String(await downloadPage(files));
    expect(page).toContain(
      'href="https://github.com/o/r/releases/download/v0.6.3/Synqroy-0.6.3-win-x64.exe"',
    );
    expect(page).not.toContain('NaN');
    expect(page).toContain('Installer (.exe) · v0.6.3');
  });

  it('keeps what GitHub says when it does answer', async () => {
    const list = withInstaller(
      githubReleases('o/r', Date.now, () => Promise.resolve(answer)),
      windowsInstaller('o/r', '0.6.3'),
    );
    expect((await list()).map((f) => f.url)).toEqual([url]);
  });
});
