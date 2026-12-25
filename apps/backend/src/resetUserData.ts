/**
 * `pnpm --filter @synqroy/backend reset:user-data [--accounts] [--apply]`: deletes what every account
 * has synced (calendar items, folders, alerts, settings), so the extensions can fill it again.
 * Nothing else changes: sign-ins, devices, installed extensions, the store, developers and admins stay.
 * Every device is told to start again the next time it syncs, and drops its own copy of the old
 * data (after making a backup).
 *
 * With `--accounts` the whole user side starts from nothing: the people themselves (so the same
 * address signs up as new), their sign-ins, devices, installed extensions, files, assistant
 * conversations, reviews and install counts. The store (extensions, versions, publishers and
 * their tokens), developers and admins stay.
 *
 * Without `--apply` it only reports what it would delete.
 */
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { forUser } from './data/user.js';
import { log } from './log.js';
import { eraseFiles } from './files.js';
import { openStorage, type Storage } from './storage/index.js';
import type { Db } from './storage/types.js';

export interface Report {
  readonly userId: string;
  readonly things: number;
}

/** What each account holds, and (with `apply`) deletes it. */
export async function resetUserData(db: Db, apply: boolean): Promise<Report[]> {
  const report: Report[] = [];
  for (const r of await db.all('SELECT user_id FROM sync_state ORDER BY user_id')) {
    const userId = String(r.user_id);
    const n = await db.get(
      'SELECT COUNT(*) AS n FROM sync_entities WHERE user_id = ? AND json IS NOT NULL',
      [userId],
    );
    report.push({ userId, things: Number(n?.n ?? 0) });
    if (apply) await forUser(db, userId).resetData();
  }
  return report;
}

/** Tables of the main database that belong to people, never to the store, developers or admins. */
const PEOPLE_TABLES = [
  'sync_entities',
  'sync_ops',
  'sync_aliases',
  'sync_state',
  'conflicts',
  'installations',
  'job_leases',
  'files',
  'ai_usage',
  'ai_turns',
  'assistant_threads',
  'user_layout',
  'devices',
  'refresh_used',
  'user_sessions',
  'auth_flows',
  'auth_codes',
];

/** What the sign-in library and the usernames keep for people. */
const ACCOUNT_TABLES = ['session', 'account', 'verification', 'synqroy_username'];

const count = async (db: Db, table: string, userId?: string): Promise<number | undefined> => {
  try {
    const r =
      userId === undefined
        ? await db.get(`SELECT COUNT(*) AS n FROM ${table}`)
        : await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [userId]);
    return Number(r?.n ?? 0);
  } catch {
    return undefined; // This server never made the table.
  }
};

/** The people-side of the whole server, emptied. The store, developers and admins are untouched. */
export async function resetWholeUserSide(
  storage: Storage,
  apply: boolean,
): Promise<{ table: string; rows: number }[]> {
  const out: { table: string; rows: number }[] = [];
  const note = (table: string, rows: number | undefined): void => {
    if (rows !== undefined) out.push({ table, rows });
  };
  const scope = storage.scope('user');
  const people = scope.prefix + 'user';
  const ids = (await scope.db.all(`SELECT id FROM ${people}`)).map((r) => String(r.id));

  // Files first: their records say which stored files belong to whom.
  for (const id of ids) {
    if (apply) await eraseFiles(storage.blobs, forUser(storage.main, id));
  }
  // Reviews and install counts of these people only (developers keep theirs).
  for (const table of ['market_reviews', 'market_installs']) {
    let rows = 0;
    for (const id of ids) rows += (await count(storage.main, table, id)) ?? 0;
    note(table, rows);
    if (apply) {
      for (const id of ids) await storage.main.run(`DELETE FROM ${table} WHERE user_id = ?`, [id]);
    }
  }
  for (const table of PEOPLE_TABLES) {
    note(table, await count(storage.main, table));
    if (apply) await storage.main.run(`DELETE FROM ${table}`).catch(() => undefined);
  }
  for (const name of ACCOUNT_TABLES) {
    const table = name === 'synqroy_username' ? scope.table(name) : scope.prefix + name;
    note(table, await count(scope.db, table));
    if (apply) await scope.db.run(`DELETE FROM ${table}`).catch(() => undefined);
  }
  note(people, ids.length);
  if (apply) await scope.db.run(`DELETE FROM ${people}`);
  return out;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split(/[\\/]/).at(-1) ?? '')
) {
  for (const file of ['.env.local', '.env']) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
  const apply = process.argv.includes('--apply');
  const config = loadConfig({ ...process.env });
  const storage = await openStorage(config);
  if (process.argv.includes('--accounts')) {
    const rows = await resetWholeUserSide(storage, apply);
    for (const r of rows) log(`${r.table}: ${String(r.rows)}`);
    log(
      apply
        ? 'The whole user side was deleted.'
        : 'Nothing was changed. Run again with --apply to delete.',
    );
    await storage.close();
    process.exit(0);
  }
  const report = await resetUserData(storage.main, apply);
  const total = report.reduce((sum, r) => sum + r.things, 0);
  log(
    `${apply ? 'Deleted' : 'Would delete'} ${String(total)} saved things from ${String(report.length)} accounts.`,
  );
  if (!apply) log('Nothing was changed. Run again with --apply to delete.');
  await storage.close();
}
