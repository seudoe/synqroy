/** Puts the server together. Tests build one with a fake clock, mailer and provider. */
import { log } from './log.js';
import type { AiProvider } from '@synqroy/ai';
import { EXT_COMPAT_VERSION } from '@synqroy/host/config';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdmins } from './admins.js';
import { devsStore } from './devs.js';
import { peopleStore } from './people.js';
import { auditLog } from './audit.js';
import { createAccounts, readAccessToken, type Mailer } from './auth.js';
import { mailerFor } from './mail.js';
import { retireOldData } from './retire.js';
import type { Config } from './config.js';
import { openStorage, type Storage } from './storage/index.js';
import { devicesStore } from './data/devices.js';
import { allUsers, forUser } from './data/user.js';
import { eventHub, type Deps } from './deps.js';
import { ApiError, rateLimiter, type Env } from './http.js';
import {
  Gateway,
  KeyRotator,
  configuredProviders,
  transcriber,
  type Transcriber,
} from './providers.js';
import { aiRoutes } from './routes/ai.js';
import { apiRoutes } from './routes/api.js';
import { extensionRoutes, internet } from './routes/extensions.js';
import { marketRoutes, publishRoutes } from './routes/market.js';
import { marketStore } from './market/market.js';
import { sharedCache, type Reach } from './market/shared.js';
import { adminRoutes } from './routes/admin.js';
import { devRoutes } from './routes/dev.js';
import { userRoutes } from './routes/user.js';
import { signInRoutes } from './routes/signin.js';
import { gcalRoutes } from './routes/gcalLink.js';
import { catalogueRoutes } from './routes/catalogue.js';
import {
  desktopVersion,
  githubReleases,
  windowsInstaller,
  withInstaller,
} from './site/githubReleases.js';
import { siteRoutes } from './site/routes.js';
import { serveWeb } from './web.js';

/** A folder found from this file, which sits one level below the package before and after a build. */
const fromHere = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

const TOMBSTONE_TTL_MS = 180 * 24 * 3_600_000;

export interface Options {
  readonly mail?: Mailer;
  readonly now?: () => number;
  readonly providers?: readonly AiProvider[];
  readonly transcribe?: Transcriber;
  /** How shared data is fetched. */
  readonly reach?: Reach;
  /** The built web app, when there is one. */
  readonly webDir?: string;
  /** How Google is reached for linking a calendar (tests). */
  readonly google?: typeof fetch;
  /** Storage that is already open (tests); otherwise it is opened from the settings. */
  readonly storage?: Storage;
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
export async function createServer(config: Config, options: Options = {}) {
  const now = options.now ?? Date.now;
  const retired = retireOldData(config.dataDir, now());
  if (retired !== undefined) log(`Old accounts and data were moved to ${retired}.`);
  const storage = options.storage ?? (await openStorage(config));
  const db = storage.main;
  const mail = options.mail ?? mailerFor(config);
  const accounts = await createAccounts(config, mail, storage, 'user');
  const devAccounts = await createAccounts(config, mail, storage, 'dev');
  const admins = await createAdmins(config, mail, storage, now);
  const system = allUsers(db);
  const groqRotator =
    config.groqApiKeys.length > 0 ? new KeyRotator(config.groqApiKeys, now) : undefined;
  const deps: Deps = {
    config,
    accounts,
    devAccounts,
    admins,
    devs: devsStore(db, now),
    people: peopleStore(db, now),
    userData: (userId) => forUser(db, userId),
    audit: auditLog(db, now),
    devices: devicesStore(db),
    events: eventHub(),
    gateway: new Gateway(
      options.providers ??
        configuredProviders(config, {
          now,
          ...(groqRotator === undefined ? {} : { groqRotator }),
        }),
      now,
    ),
    transcribe:
      options.transcribe ??
      transcriber(config, fetch, {
        now,
        ...(groqRotator === undefined ? {} : { rotator: groqRotator }),
      }),
    market: await marketStore(db, storage.blobs, now),
    blobs: storage.blobs,
    shared: sharedCache(options.reach ?? internet, now, EXT_COMPAT_VERSION),
    limit: rateLimiter(now),
    now,
    allUsersAiRequests: system.aiRequests,
  };
  await system.prune(now() - TOMBSTONE_TTL_MS);
  await admins.prune();

  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID());
    c.header('x-request-id', c.var.requestId);
    await next();
  });
  app.onError((error, c) => {
    const api =
      error instanceof ApiError
        ? error
        : new ApiError(500, 'INTERNAL', 'Something went wrong on the server.');
    if (api !== error) log(`request ${c.var.requestId} failed:`, error);
    return c.json(
      {
        error: {
          code: api.code,
          message: api.message,
          ...(api.details === undefined ? {} : { details: api.details }),
          requestId: c.var.requestId,
        },
      },
      api.status,
    );
  });
  app.notFound((c) =>
    c.json(
      { error: { code: 'NOT_FOUND', message: 'No such route.', requestId: c.var.requestId } },
      404,
    ),
  );

  app.get('/v1/health', (c) => c.json({ ok: true }));
  // Only the provider callbacks of Better Auth are public; its other endpoints stay internal.
  for (const [kind, set] of [
    ['user', accounts],
    ['dev', devAccounts],
  ] as const) {
    app.get(`/api/auth/${kind}/callback/*`, (c) => set.auth.handler(c.req.raw));
    app.post(`/api/auth/${kind}/callback/*`, (c) => set.auth.handler(c.req.raw));
  }
  app.route(
    '/',
    siteRoutes({
      assets: fromHere('../site'),
      docs: fromHere('../../../docs/dev'),
      releases: join(config.dataDir, 'releases'),
      ...(config.SYNQROY_RELEASES_REPO === undefined
        ? {}
        : {
            // The link to the Windows installer comes from the desktop app's own version, so it
            // follows each release without anyone editing it.
            hosted: withInstaller(
              githubReleases(config.SYNQROY_RELEASES_REPO),
              ((v) => (v === null ? null : windowsInstaller(config.SYNQROY_RELEASES_REPO, v)))(
                desktopVersion(fromHere('../../desktop/package.json')),
              ),
            ),
          }),
    }),
  );
  app.route('/admin', adminRoutes(deps));
  app.route('/dev', devRoutes(deps));
  app.route('/user', userRoutes(deps));
  app.route('/v1', signInRoutes(deps));
  app.route('/v1', gcalRoutes(deps, options.google));
  app.route('/extensions', catalogueRoutes(deps));
  // Takes a publishing token, so it comes before the device sign-in check.
  app.route('/v1/market', publishRoutes(deps));

  // Everything registered from here on needs a signed-in, still-active device.
  const signedIn = new Hono<Env>();
  signedIn.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const session = readAccessToken(config.secret, token, now());
    if (session === undefined) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in first.');
    const status = await deps.devices.status(session);
    if (status !== 'active') {
      throw status === 'wipe'
        ? new ApiError(401, 'DEVICE_WIPE', 'This device was removed and asked to erase.')
        : new ApiError(401, 'SESSION_ENDED', 'Sign in again.');
    }
    deps.limit(`user:${session.userId}`, 600, 60_000);
    c.set('session', session);
    c.set('user', forUser(db, session.userId));
    await next();
  });
  signedIn.route('/ai', aiRoutes(deps));
  signedIn.route('/market', marketRoutes(deps));
  signedIn.route('/ext', extensionRoutes(deps));
  signedIn.route('/', apiRoutes(deps));
  app.route('/v1', signedIn);
  if (options.webDir !== undefined) serveWeb(app, options.webDir);

  return {
    app,
    deps,
    storage,
    async close(): Promise<void> {
      await storage.close();
    },
    /** Stopping for good: one last backup, then close. */
    async shutdown(): Promise<void> {
      try {
        await storage.backupNow();
      } finally {
        await storage.close();
      }
    },
  };
}
