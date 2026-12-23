/** Server settings from the environment (and `apps/backend/.env` when present). */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const optional = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v === '' ? undefined : v));
const count = (fallback: number) => z.coerce.number().int().nonnegative().default(fallback);
const singleKey = optional.refine((v) => v?.includes(',') !== true, {
  error: 'Give exactly one Gemini key. Keys are not rotated for Gemini.',
});

/** Splits comma-separated API keys, trims whitespace, drops blanks and preserves first-seen order. */
function parseKeyList(...values: (string | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (value === undefined) continue;
    for (const part of value.split(',')) {
      const key = part.trim();
      if (key !== '') seen.add(key);
    }
  }
  return [...seen];
}

const EnvSchema = z.object({
  SYNQROY_HOST: z.string().default('127.0.0.1'),
  SYNQROY_PORT: count(8787),
  SYNQROY_DATA_DIR: z.string().default('data'),
  SYNQROY_PUBLIC_URL: optional,
  /** A public GitHub repository, `owner/name`, whose newest release holds the installers. */
  SYNQROY_RELEASES_REPO: optional,
  SYNQROY_SECRET: optional,
  /** Where the database lives: a SQLite file here, or Postgres (Supabase, Neon …). */
  SYNQROY_DB: z.enum(['sqlite', 'postgres']).default('sqlite'),
  SYNQROY_DATABASE_URL: optional,
  /** Where packages and the signing key live: this disk, or Supabase Storage. */
  SYNQROY_FILES: z.enum(['disk', 'supabase']).default('disk'),
  SUPABASE_URL: optional,
  SUPABASE_SERVICE_ROLE_KEY: optional,
  SYNQROY_STORAGE_BUCKET: z.string().default('synqroy'),
  /** How often SQLite files are copied to file storage; unset means 10 when that makes sense. */
  SYNQROY_BACKUP_MINUTES: optional,
  /** How often a public server calls itself; 0 turns that off. */
  SYNQROY_KEEP_ALIVE_MINUTES: count(10),
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  GITHUB_CLIENT_ID: optional,
  GITHUB_CLIENT_SECRET: optional,
  LINKEDIN_CLIENT_ID: optional,
  LINKEDIN_CLIENT_SECRET: optional,
  /** Addresses that may sign in to /admin, comma separated. */
  SYNQROY_ADMIN_EMAILS: optional,
  SYNQROY_SMTP_HOST: optional,
  SYNQROY_SMTP_PORT: count(465),
  SYNQROY_SMTP_USER: optional,
  SYNQROY_SMTP_PASSWORD: optional,
  SYNQROY_MAIL_FROM: optional,
  /** Lets the Google client above send mail by the Gmail API; used instead of SMTP. */
  SYNQROY_GMAIL_REFRESH_TOKEN: optional,
  GROQ_API_KEY: optional,
  GROQ_API_KEYS: optional,
  GROQ_MODEL: z.string().default('openai/gpt-oss-120b'),
  GEMINI_API_KEY: singleKey,
  GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
  /** Tried when the model above is busy or limited. */
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-3.5-flash-lite'),
  AI_DAILY_ASSISTANT: count(50),
  AI_DAILY_CAPTURE: count(20),
  AI_DAILY_MAIL: count(150),
  AI_DAILY_VOICE: count(100),
  /** Previews of speech while it is still being said; one roughly every second. */
  AI_DAILY_VOICE_LIVE: count(1800),
  AI_DAILY_EXTENSION: count(20),
  AI_DAILY_ALL_USERS: count(2000),
});

export type Config = Omit<z.infer<typeof EnvSchema>, 'SYNQROY_DATA_DIR'> & {
  readonly dataDir: string;
  readonly publicUrl: string;
  readonly secret: string;
  /** All configured Groq API keys in order (from `GROQ_API_KEY` and `GROQ_API_KEYS`). */
  readonly groqApiKeys: readonly string[];
  /** Minutes between database backups; 0 when none are made. */
  readonly backupMinutes: number;
  /** The addresses of SYNQROY_ADMIN_EMAILS, small letters. */
  readonly adminEmails: readonly string[];
  /** Neither listening to nor published for other computers. */
  readonly localOnly: boolean;
};

/** A secret generated on first start, so a local server needs no setup. */
function storedSecret(dir: string): string {
  const file = join(dir, 'secret');
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    const secret = randomBytes(48).toString('base64url');
    writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid server settings.\n${problems.join('\n')}`);
  }
  const e = parsed.data;
  const groqApiKeys = parseKeyList(e.GROQ_API_KEY, e.GROQ_API_KEYS);
  const dataDir = resolve(e.SYNQROY_DATA_DIR);
  mkdirSync(dataDir, { recursive: true });
  const problems: string[] = [];
  if (e.SYNQROY_DB === 'postgres' && e.SYNQROY_DATABASE_URL === undefined) {
    problems.push('SYNQROY_DB=postgres needs SYNQROY_DATABASE_URL.');
  }
  if (e.SYNQROY_FILES === 'supabase') {
    if (e.SUPABASE_URL === undefined) problems.push('SYNQROY_FILES=supabase needs SUPABASE_URL.');
    if (e.SUPABASE_SERVICE_ROLE_KEY === undefined) {
      problems.push('SYNQROY_FILES=supabase needs SUPABASE_SERVICE_ROLE_KEY.');
    }
  }
  const minutes =
    e.SYNQROY_BACKUP_MINUTES === undefined ? undefined : Number(e.SYNQROY_BACKUP_MINUTES);
  if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 0)) {
    problems.push('SYNQROY_BACKUP_MINUTES must be a whole number of minutes (0 turns it off).');
  }
  if (problems.length > 0) throw new Error(`Invalid server settings.\n${problems.join('\n')}`);
  const publicUrl = e.SYNQROY_PUBLIC_URL ?? `http://127.0.0.1:${String(e.SYNQROY_PORT)}`;
  return {
    ...e,
    GROQ_API_KEY: groqApiKeys[0],
    groqApiKeys,
    dataDir,
    publicUrl,
    localOnly: [e.SYNQROY_HOST, new URL(publicUrl).hostname].every((h) =>
      ['127.0.0.1', 'localhost', '::1'].includes(h),
    ),
    secret: e.SYNQROY_SECRET ?? storedSecret(dataDir),
    backupMinutes:
      minutes ?? (e.SYNQROY_DB === 'sqlite' && e.SYNQROY_FILES === 'supabase' ? 10 : 0),
    adminEmails: (e.SYNQROY_ADMIN_EMAILS ?? '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a !== ''),
  };
}
