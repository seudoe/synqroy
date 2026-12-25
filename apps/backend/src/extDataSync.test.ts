/** What an extension saves for the person goes through the same sync as the calendar, with a size guard. */
import { limits } from '@synqroy/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builder } from '../test/fixtures.js';
import { forUser } from './data/user.js';
import { SCHEMA } from './storage/schema.js';
import { openSqlite } from './storage/sqlite.js';
import { pull, push } from './sync.js';

const dir = mkdtempSync(join(tmpdir(), 'synqroy-extsync-'));
const db = openSqlite(join(dir, 'x.db'));
await db.exec(SCHEMA);
afterAll(async () => {
  await db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Still open on Windows.
  }
});

const NOW = 1_800_000_000_000;
const set = (extId: string, key: string, value: unknown) =>
  builder().setExtData(null, { extId, key, value: value as never });

describe('extension data on the server', () => {
  it('keeps a saved value for the account and hands it to another device', async () => {
    const user = forUser(db, 'ext-user-1');
    const [a, b] = await push(
      user,
      'device-a',
      [set('a.b', 'joined|1', { id: 1 }), set('a.b', 'joined|1', { id: 2 })],
      NOW,
    );
    expect([a?.status, b?.status]).toEqual(['applied', 'applied']);
    const page = await pull(user, 0, 100);
    if (typeof page === 'string') throw new Error(page);
    expect(page.changes.filter((c) => c.type === 'extData')).toMatchObject([
      { key: 'a.b|joined|1', entity: { extId: 'a.b', key: 'joined|1', value: { id: 2 } } },
    ]);
    // Another account sees none of it.
    const other = await pull(forUser(db, 'ext-user-2'), 0, 100);
    if (typeof other === 'string') throw new Error(other);
    expect(other.changes).toEqual([]);
  });

  it('removes a value, and tells devices that it is gone', async () => {
    const user = forUser(db, 'ext-user-3');
    const entity = { extId: 'a.b', key: 'k', value: 1 as never };
    await push(user, 'd', [builder().setExtData(null, entity)], NOW);
    const [r] = await push(user, 'd', [builder().removeExtData(entity)], NOW);
    expect(r?.status).toBe('applied');
    const page = await pull(user, 0, 100);
    if (typeof page === 'string') throw new Error(page);
    expect(page.changes).toMatchObject([{ type: 'extData', key: 'a.b|k', entity: null }]);
  });

  it('refuses a value that is too large and an extension that has used its share', async () => {
    const user = forUser(db, 'ext-user-4');
    const [big] = await push(
      user,
      'd',
      [set('a.b', 'big', 'x'.repeat(limits.extDataValueMaxBytes * 2))],
      NOW,
    );
    expect(big).toMatchObject({ status: 'rejected', code: 'QUOTA' });

    // About 200 KB each: three fit within one extension's share (with the server's margin), a fourth does not.
    const piece = 'y'.repeat(200 * 1024 - 100);
    const results = await push(
      user,
      'd',
      [0, 1, 2, 3].map((i) => set('a.b', `p${String(i)}`, piece)),
      NOW,
    );
    expect(results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied', 'rejected']);
    // Another extension has a share of its own.
    const [mine] = await push(user, 'd', [set('c.d', 'k', piece)], NOW);
    expect(mine?.status).toBe('applied');
  });

  it('rejects a value that is not valid JSON data', async () => {
    const [r] = await push(forUser(db, 'ext-user-5'), 'd', [set('a|b', 'k', 1)], NOW);
    expect(r).toMatchObject({ status: 'rejected', code: 'VALIDATION' });
  });
});
