/** Serves the built web app, so it and the API share one address. */
import type { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { Env } from './http.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

/** Scripts and requests only from here: the tokens in this page must not be readable by others. */
const POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  // Google Calendar sync talks to Google from the page, with the person's own token.
  "connect-src 'self' https://www.googleapis.com https://gmail.googleapis.com https://oauth2.googleapis.com",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** The page that runs extension code. */
const EXTENSION_HOST = 'ext-host.html';

/** The policy source that allows the page's own inline script and nothing else inline. */
function scriptHash(page: string): string {
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? '';
  const hash = createHash('sha256').update(script.replaceAll('\r\n', '\n')).digest('base64');
  return `'sha256-${hash}'`;
}

/**
 * No origin (so none of this site's storage), no network, and no script but its own one block and
 * the data address it starts as a worker, which
 * inherits this policy.
 */
function extensionPolicy(page: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    `script-src ${scriptHash(page)} data:`,
    'worker-src data:',
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/** The page that shows an extension view. */
const EXTENSION_VIEW = 'ext-view.html';

/**
 * As strict as the desktop's views: no origin, no network, and no script but the page's own one
 * block and the data addresses the app puts the view's files in.
 */
function viewPolicy(page: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    `script-src ${scriptHash(page)} data: 'wasm-unsafe-eval'`,
    "style-src data: 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}

function policyFor(name: string, body: Uint8Array): string {
  if (name === EXTENSION_HOST) return extensionPolicy(new TextDecoder().decode(body));
  if (name === EXTENSION_VIEW) return viewPolicy(new TextDecoder().decode(body));
  return POLICY;
}

/** The web app's pages: its sign-in return, and a person's own calendar. */
const APP_PAGE = /^\/(callback|gcal\/return|user\/[^/]+\/calendar)$/;

export function serveWeb(app: Hono<Env>, dir: string): void {
  const root = resolve(dir);
  app.get('*', async (c, next) => {
    const path = c.req.path;
    if (/^\/(v1|api|store)(\/|$)/.test(path)) return next();
    // The app's own addresses have no extension; each of them is the one page. Any other address
    // without an extension belongs to the website, so it is not the app's to answer.
    if (extname(path) === '' && !APP_PAGE.test(path)) return next();
    const name = extname(path) === '' ? 'index.html' : decodeURIComponent(path.slice(1));
    const file = resolve(join(root, name));
    if (!file.startsWith(root + sep)) return next();
    const body = await readFile(file).catch(() => undefined);
    if (body === undefined) return next();
    return c.body(new Uint8Array(body), 200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': name.startsWith('assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
      'content-security-policy': policyFor(name, body),
      // A view must not leak what it reads through name lookups.
      'x-dns-prefetch-control': 'off',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
  });
}
