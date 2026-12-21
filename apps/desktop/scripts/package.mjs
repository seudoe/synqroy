/**
 * Packages the built app with electron-builder (prompt 04 §13).
 *   pnpm package        installers for this OS
 *   pnpm package:dir    an unpacked app in release/ (fast; what the e2e check can launch)
 *   pnpm package --copy-as-well   also copies the installers to the server's download page
 *
 * The server the app talks to first is the one address the server itself uses: SYNQROY_PUBLIC_URL,
 * from the environment or from apps/backend/.env.local (or .env). Set it there once and the server,
 * its sign-in links and this installer all agree. SYNQROY_SERVER or --server=<address> override
 * it for one build. With none of them the app uses the server on its own computer.
 *
 * electron-builder cannot read pnpm's `catalog:` specs, and the workspace layout is not what it
 * expects, so the app is staged in `.stage/` with a resolved package.json holding only the
 * runtime dependencies that are not bundled (the native modules libsql and sherpa-onnx-node, and
 * electron-updater).
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const stage = join(here, '.stage');
const dirOnly = process.argv.includes('--dir');
const copyAsWell = process.argv.includes('--copy-as-well');
const startedAt = Date.now();
const serverArg = process.argv.find((a) => a.startsWith('--server='))?.slice('--server='.length);
/** SYNQROY_PUBLIC_URL as the server would read it: the environment first, then its env files. */
function publicUrlFromServerSettings() {
  if (process.env.SYNQROY_PUBLIC_URL) return process.env.SYNQROY_PUBLIC_URL;
  for (const name of ['.env.local', '.env']) {
    try {
      const value = parseEnv(
        readFileSync(join(here, '..', 'backend', name), 'utf8'),
      ).SYNQROY_PUBLIC_URL;
      if (value) return value;
    } catch {
      /* no such file */
    }
  }
  return undefined;
}
const server = serverArg ?? process.env.SYNQROY_SERVER ?? publicUrlFromServerSettings();
if (server !== undefined) process.stdout.write(`The app will talk to ${server} first.\n`);
if (server !== undefined && !/^https?:\/\//.test(server)) {
  throw new Error(`The server address must start with http:// or https://, not "${server}".`);
}

const workspace = readFileSync(join(here, '..', '..', 'pnpm-workspace.yaml'), 'utf8');
const catalog = Object.fromEntries(
  [...workspace.matchAll(/^ {2}'?([@\w./-]+)'?: ([\w.^~-]+)\s*$/gm)].map((m) => [m[1], m[2]]),
);
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const pin = (name) => {
  const v = catalog[name];
  if (v === undefined) throw new Error(`${name} is not in the pnpm catalog`);
  return v;
};

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const d of ['main', 'preload', 'data', 'speech', 'extensions', 'renderer'])
  cpSync(join(here, 'dist', d), join(stage, 'dist', d), { recursive: true });
cpSync(join(here, 'electron-builder.yml'), join(stage, 'electron-builder.yml'));
cpSync(join(here, 'build'), join(stage, 'build'), { recursive: true });
// The window and tray icon, read at runtime from beside the main bundle.
for (const file of ['icon-dark.png', 'icon-light.png'])
  cpSync(join(here, 'build', file), join(stage, 'dist', 'main', file));
mkdirSync(join(stage, 'scripts'), { recursive: true });
cpSync(join(here, 'scripts', 'fuses.cjs'), join(stage, 'scripts', 'fuses.cjs'));
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'synqroy',
      productName: 'Synqroy',
      version: pkg.version === '0.0.0' ? '0.1.0' : pkg.version,
      description: pkg.description,
      author: 'Synqroy contributors',
      main: 'dist/main/index.cjs',
      ...(server === undefined ? {} : { synqroy: { server: new URL(server).origin } }),
      dependencies: {
        libsql: pin('libsql'),
        'electron-updater': pin('electron-updater'),
        'sherpa-onnx-node': pin('sherpa-onnx-node'),
      },
      devDependencies: { '@electron/fuses': pin('@electron/fuses') },
    },
    null,
    2,
  ),
);

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], stage);
const builder = join(here, 'node_modules', '.bin', 'electron-builder');
run(
  builder,
  [
    '--config',
    'electron-builder.yml',
    `-c.electronVersion=${pin('electron')}`,
    `-c.directories.output=${join(here, 'release')}`,
    ...(dirOnly ? ['--dir'] : []),
  ],
  stage,
);
rmSync(stage, { recursive: true, force: true });

if (copyAsWell && !dirOnly) {
  const releases = join(here, '..', 'backend', 'data', 'releases');
  mkdirSync(releases, { recursive: true });
  // Only what this run wrote, so an old installer left in release/ is not published again.
  const built = readdirSync(join(here, 'release')).filter(
    (name) =>
      /\.(exe|dmg|AppImage|deb)$/.test(name) &&
      statSync(join(here, 'release', name)).mtimeMs >= startedAt,
  );
  if (built.length === 0) throw new Error('No new installer was found in release/ to copy.');
  for (const name of built) {
    cpSync(join(here, 'release', name), join(releases, name));
    process.stdout.write(`Copied ${name} to ${releases}\n`);
  }
}
