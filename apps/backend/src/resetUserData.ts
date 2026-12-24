/**
 * `pnpm --filter @synqroy/backend reset:user-data [--apply]`: deletes what every account has synced
 * (calendar items, folders, alerts, settings), so the extensions can fill it again. Nothing else
 * changes: sign-ins, devices, installed extensions, the store, developers and admins stay.
 *
 * Without `--apply` it only reports what it would delete. Every device is told to start again the
 * next time it syncs, and drops its own copy of the old data (after making a backup).
 */
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { forUser } from './data/user.js';
import { log } from './log.js';
import { openStorage } from './storage/index.js';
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
  const report = await resetUserData(storage.main, apply);
  const total = report.reduce((sum, r) => sum + r.things, 0);
  log(
    `${apply ? 'Deleted' : 'Would delete'} ${String(total)} saved things from ${String(report.length)} accounts.`,
  );
  if (!apply) log('Nothing was changed. Run again with --apply to delete.');
  await storage.close();
}
