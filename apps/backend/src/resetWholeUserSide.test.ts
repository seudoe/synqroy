/** Starting the people side from nothing must leave the store, developers and admins alone. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { forUser } from './data/user.js';
import { resetWholeUserSide } from './resetUserData.js';
import { openStorage } from './storage/index.js';

const dir = mkdtempSync(join(tmpdir(), 'synqroy-wipe-'));
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Still open on Windows.
  }
});

describe('resetWholeUserSide', () => {
  it('reports first, then deletes only the people', async () => {
    const storage = await openStorage(loadConfig({ SYNQROY_DATA_DIR: dir }));
    const people = storage.scope('user').db;
    const devs = storage.scope('dev').db;
    await people.exec(
      `CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT); CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT);`,
    );
    await devs.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT);`);
    await people.run('INSERT INTO user VALUES (?,?)', ['p1', 'a@x.test']);
    await people.run('INSERT INTO session VALUES (?,?)', ['s1', 'p1']);
    await devs.run('INSERT INTO user VALUES (?,?)', ['d1', 'a@x.test']);
    const main = storage.main;
    await forUser(main, 'p1').put({ type: 'alert', key: 'a', entity: { id: 'a' } }, 1);
    await main.run('INSERT INTO installations VALUES (?,?,?,?)', ['p1', 'x', '{}', 1]);
    await main.run('INSERT INTO market_installs VALUES (?,?,?)', ['usen.unstop', 'p1', 1]);
    await main.run('INSERT INTO market_installs VALUES (?,?,?)', ['usen.unstop', 'dev-1', 1]);
    await main.run('INSERT INTO market_reviews VALUES (?,?,?,?,?,?)', [
      'usen.unstop',
      'p1',
      'p',
      5,
      't',
      1,
    ]);
    await main.run('INSERT INTO market_publishers VALUES (?,?,?)', ['usen', 'dev-1', 1]);
    await main.run('INSERT INTO market_extensions VALUES (?,?,?)', ['usen.unstop', 'usen', 1]);
    await main.run('INSERT INTO dev_sessions VALUES (?,?,?)', ['h', 'dev-1', 9]);

    const dry = await resetWholeUserSide(storage, false);
    expect(dry).toContainEqual({ table: 'user', rows: 1 });
    expect(dry).toContainEqual({ table: 'installations', rows: 1 });
    expect(await people.get('SELECT COUNT(*) AS n FROM user')).toMatchObject({ n: 1 });

    await resetWholeUserSide(storage, true);
    const n = async (db: typeof main, sql: string): Promise<number> =>
      Number((await db.get(sql))?.n);
    expect(await n(people, 'SELECT COUNT(*) AS n FROM user')).toBe(0);
    expect(await n(people, 'SELECT COUNT(*) AS n FROM session')).toBe(0);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM installations')).toBe(0);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM sync_entities')).toBe(0);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM market_reviews')).toBe(0);
    // A developer's own rows stay.
    expect(await n(main, "SELECT COUNT(*) AS n FROM market_installs WHERE user_id = 'dev-1'")).toBe(
      1,
    );
    expect(await n(main, 'SELECT COUNT(*) AS n FROM market_installs')).toBe(1);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM market_publishers')).toBe(1);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM market_extensions')).toBe(1);
    expect(await n(main, 'SELECT COUNT(*) AS n FROM dev_sessions')).toBe(1);
    expect(await n(devs, 'SELECT COUNT(*) AS n FROM user')).toBe(1);
    await storage.close();
  });
});
