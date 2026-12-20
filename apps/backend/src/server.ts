/** `pnpm dev:server`: the backend as its own local process. */
import { log } from './log.js';
import { serve } from '@hono/node-server';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from './app.js';
import { loadConfig } from './config.js';
import { keepAlive } from './keepAlive.js';
import { hasMailService, mailServiceName } from './mail.js';

// A value already set is kept, so .env.local wins over .env.
for (const file of ['.env.local', '.env']) {
  if (existsSync(file)) process.loadEnvFile(file);
}

// The download page offers this repository's newest release; set the variable empty to turn that off.
const config = loadConfig({ SYNQROY_RELEASES_REPO: 'seudoe/synqroy', ...process.env });
// The web app's build output, found from where this file was built.
const webDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
const hasWeb = existsSync(`${webDir}/index.html`);
const server = await createServer(config, hasWeb ? { webDir } : {});
serve({ fetch: server.app.fetch, hostname: config.SYNQROY_HOST, port: config.SYNQROY_PORT }, () => {
  const groqLabel =
    config.groqApiKeys.length === 0
      ? undefined
      : config.groqApiKeys.length === 1
        ? 'Groq'
        : `Groq (${String(config.groqApiKeys.length)} keys, rotating)`;
  const ai = [groqLabel, config.GEMINI_API_KEY === undefined ? undefined : 'Gemini'].filter(
    Boolean,
  );
  log(`Synqroy server on ${config.publicUrl}`);
  log(`Website: ${config.publicUrl}/`);
  log(
    hasWeb ? 'Web app: served at /user/<name>/calendar' : 'Web app: not built (pnpm start:local)',
  );
  log(`Extensions: ${config.publicUrl}/extensions`);
  log(
    config.adminEmails.length === 0
      ? 'Admin page: no addresses listed (SYNQROY_ADMIN_EMAILS); /admin signs nobody in.'
      : `Admin page: ${config.publicUrl}/admin (${String(config.adminEmails.length)} listed)`,
  );
  log(
    hasMailService(config)
      ? `Mail: sent through ${mailServiceName(config)}`
      : config.localOnly
        ? 'Mail: not set; codes are printed here.'
        : 'Mail: not set (Gmail API or SYNQROY_SMTP_*); no codes can be sent.',
  );
  for (const [kind, set] of [
    ['people', server.deps.accounts],
    ['developers', server.deps.devAccounts],
  ] as const) {
    for (const provider of set.socialProviders) {
      log(
        `Redirect address for ${provider} (${kind}): ${config.publicUrl}/api/auth/${set.kind}/callback/${provider}`,
      );
    }
  }
  log(
    config.SYNQROY_DB === 'postgres'
      ? 'Database: Postgres (SYNQROY_DATABASE_URL)'
      : `Database: SQLite files in ${config.dataDir}`,
  );
  log(
    config.SYNQROY_FILES === 'supabase'
      ? `Files: Supabase Storage, bucket "${config.SYNQROY_STORAGE_BUCKET}"`
      : `Files: ${config.dataDir}`,
  );
  if (
    !config.localOnly &&
    config.SYNQROY_SECRET === undefined &&
    (config.SYNQROY_DB === 'postgres' || config.SYNQROY_FILES === 'supabase')
  ) {
    log(
      'Warning: SYNQROY_SECRET is not set, so it is made on this disk. If the host wipes the disk, everyone is signed out. Set SYNQROY_SECRET.',
    );
  }
  if (config.backupMinutes > 0) {
    log(`Backup: SQLite copied to file storage every ${String(config.backupMinutes)} minutes`);
  }
  log(`AI: ${ai.join(', then ') || 'placeholder replies (no key set)'}`);
  keepAlive(config);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    // One last copy, so a restart loses nothing; then exit even if it fails.
    server
      .shutdown()
      .catch((error: unknown) => {
        log(`Shutdown copy failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        process.exit(0);
      });
  });
}
