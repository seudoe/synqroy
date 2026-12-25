/**
 * Everything a signed-in user can read or write. The user id is bound once, here, and is part of
 * every statement, so a route cannot reach another account (decision K4).
 */
import {
  AlertSchema,
  DirectorySchema,
  ExtDataSchema,
  GrantSchema,
  ItemSchema,
  OverlaySchema,
  RecurrenceExceptionSchema,
  TrackerLinkSchema,
  type Directory,
  type EntityType,
  type Item,
} from '@synqroy/core';
import type { Change, Conflict, Write } from '@synqroy/sync';
import type { z } from 'zod';
import type { Db, Row } from '../storage/index.js';

const SCHEMAS: Record<EntityType, z.ZodType> = {
  item: ItemSchema,
  directory: DirectorySchema,
  exception: RecurrenceExceptionSchema,
  alert: AlertSchema,
  grant: GrantSchema,
  trackerLink: TrackerLinkSchema,
  overlay: OverlaySchema,
  extData: ExtDataSchema,
};

export const isValidEntity = (type: EntityType, entity: object): boolean =>
  SCHEMAS[type].safeParse(entity).success;

/** Conversations and the marks of deleted ones; the oldest go first. */
/** The `sync_ops` row that remembers when the account's data was wiped. */
const WIPE_MARK = '__wiped__';

const MAX_CHAT_ROWS = 400;

const parsed = (r: Row): object => JSON.parse(String(r.json)) as object;

export interface DeviceInfo {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

/** Lists of values go into a statement in pieces, so a long one never hits a driver's limit. */
const CHUNK = 400;
const chunks = <T>(list: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
};
const marks = (n: number): string => `(${Array.from({ length: n }, () => '?').join(',')})`;

/** The reads the sync merge asks for. The merge is synchronous; `sync.ts` feeds it from these. */
export interface Lookups {
  entity(type: EntityType, key: string): Promise<object | undefined>;
  directories(): Promise<Directory[]>;
  itemsInDirectory(id: string): Promise<Item[]>;
  findExternal(extensionId: string, externalId: string): Promise<Item | undefined>;
}

/** Everything about one account, on `db`: the server's connection, or a transaction's. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
export function records(db: Db, userId: string) {
  const all = <T extends Row = Row>(sql: string, ...p: (string | number | null)[]): Promise<T[]> =>
    db.all<T>(sql, [userId, ...p]);
  const get = (sql: string, ...p: (string | number | null)[]): Promise<Row | undefined> =>
    db.get(sql, [userId, ...p]);
  const run = (sql: string, ...p: (string | number | null)[]): Promise<number> =>
    db.run(sql, [userId, ...p]);

  const state = async (): Promise<{ seq: number; pruned: number }> => {
    const r = await get('SELECT seq, pruned_seq FROM sync_state WHERE user_id = ?');
    return { seq: Number(r?.seq ?? 0), pruned: Number(r?.pruned_seq ?? 0) };
  };
  const nextSeq = async (): Promise<number> => {
    const r = await get(
      'INSERT INTO sync_state(user_id, seq) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET seq = sync_state.seq + 1 RETURNING seq',
    );
    return Number(r?.seq);
  };

  const lookups: Lookups = {
    async entity(type, key) {
      const r = await get(
        'SELECT json FROM sync_entities WHERE user_id = ? AND type = ? AND key = ? AND json IS NOT NULL',
        type,
        key,
      );
      return r === undefined ? undefined : parsed(r);
    },
    directories: async () =>
      (
        await all(
          "SELECT json FROM sync_entities WHERE user_id = ? AND type = 'directory' AND json IS NOT NULL",
        )
      ).map((r) => parsed(r) as Directory),
    itemsInDirectory: async (id) =>
      (
        await all(
          "SELECT json FROM sync_entities WHERE user_id = ? AND type = 'item' AND directory_id = ? AND json IS NOT NULL",
          id,
        )
      ).map((r) => parsed(r) as Item),
    async findExternal(extensionId, externalId) {
      const r = await get(
        "SELECT json FROM sync_entities WHERE user_id = ? AND ext_id = ? AND external_id = ? AND type = 'item' AND json IS NOT NULL",
        extensionId,
        externalId,
      );
      return r === undefined ? undefined : (parsed(r) as Item);
    },
  };

  const put = async (w: Write, now: number): Promise<void> => {
    const e = w.entity as
      | (Partial<Item> & { source?: { extensionId?: string; externalId?: string }; extId?: string })
      | null;
    await run(
      `INSERT INTO sync_entities(user_id, type, key, json, seq, directory_id, ext_id, external_id, changed_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(user_id, type, key) DO UPDATE SET json=excluded.json, seq=excluded.seq,
         directory_id=excluded.directory_id, ext_id=excluded.ext_id, external_id=excluded.external_id,
         changed_at=excluded.changed_at`,
      w.type,
      w.key,
      e === null ? null : JSON.stringify(e),
      await nextSeq(),
      e?.directoryId ?? null,
      e?.source?.extensionId ?? e?.extId ?? null,
      e?.source?.externalId ?? null,
      now,
    );
  };

  const change = (r: Row): Change => ({
    type: String(r.type) as EntityType,
    key: String(r.key),
    entity: r.json === null ? null : parsed(r),
    seq: Number(r.seq),
  });

  const conflictsBetween = async (after: number, upTo: number): Promise<Conflict[]> =>
    (
      await all(
        'SELECT * FROM conflicts WHERE user_id = ? AND seq > ? AND seq <= ? ORDER BY seq',
        after,
        upTo,
      )
    ).map((r) => ({
      id: String(r.id),
      type: String(r.type) as EntityType,
      key: String(r.key),
      field: String(r.field),
      kept: JSON.parse(String(r.kept)) as unknown,
      lost: JSON.parse(String(r.lost)) as unknown,
      deviceId: String(r.device_id),
      createdAt: String(r.created_at),
    }));

  const devices = async (): Promise<DeviceInfo[]> =>
    (
      await all(
        'SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at',
      )
    ).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      platform: String(r.platform),
      createdAt: Number(r.created_at),
      lastSeenAt: Number(r.last_seen_at),
    }));
  const installations = async (): Promise<{ id: string; data: unknown; updatedAt: number }[]> =>
    (await all('SELECT * FROM installations WHERE user_id = ? ORDER BY id')).map((r) => ({
      id: String(r.id),
      data: JSON.parse(String(r.json)) as unknown,
      updatedAt: Number(r.updated_at),
    }));
  const layout = async (): Promise<{ rev: number; layout: unknown } | undefined> => {
    const row = await get('SELECT json, rev FROM user_layout WHERE user_id = ?');
    return row === undefined
      ? undefined
      : { rev: Number(row.rev), layout: JSON.parse(String(row.json)) as unknown };
  };

  return {
    userId,

    // ---- sync ---------------------------------------------------------------------------------
    lookups,
    put,
    /**
     * Bytes of what extensions saved for this account: one extension's (leaving out one key, the
     * one being replaced), or all of them.
     */
    async extDataBytes(extId?: string, exceptKey?: string): Promise<number> {
      const r =
        extId === undefined
          ? await get(
              "SELECT COALESCE(SUM(LENGTH(json)), 0) AS n FROM sync_entities WHERE user_id = ? AND type = 'extData' AND json IS NOT NULL",
            )
          : await get(
              "SELECT COALESCE(SUM(LENGTH(json)), 0) AS n FROM sync_entities WHERE user_id = ? AND type = 'extData' AND json IS NOT NULL AND ext_id = ? AND key <> ?",
              extId,
              exceptKey ?? '',
            );
      return Number(r?.n ?? 0);
    },
    /** Re-sends an entity so a device whose change was refused gets the true state again. */
    async resend(type: EntityType, key: string): Promise<void> {
      const exists = await get(
        'SELECT 1 AS x FROM sync_entities WHERE user_id = ? AND type = ? AND key = ?',
        type,
        key,
      );
      if (exists === undefined) return;
      const seq = await nextSeq();
      await db.run('UPDATE sync_entities SET seq = ? WHERE user_id = ? AND type = ? AND key = ?', [
        seq,
        userId,
        type,
        key,
      ]);
    },
    cursor: state,
    changesAfter: async (cursor: number, limit: number): Promise<Change[]> =>
      (
        await all(
          'SELECT type, key, json, seq FROM sync_entities WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?',
          cursor,
          limit,
        )
      ).map(change),
    currentOf: async (type: 'item' | 'directory', keys: readonly string[]): Promise<Change[]> => {
      const out: Change[] = [];
      for (const part of chunks(keys)) {
        const rows = await all(
          `SELECT type, key, json, seq FROM sync_entities WHERE user_id = ? AND type = ? AND json IS NOT NULL
             AND key IN ${marks(part.length)}`,
          type,
          ...part,
        );
        out.push(...rows.map(change));
      }
      return out;
    },
    /** Reminders, exceptions, links and overlays of these items. */
    recordsOf: async (itemIds: readonly string[]): Promise<Change[]> => {
      const out: Change[] = [];
      const owner = `COALESCE(${db.jsonText('json', 'itemId')}, ${db.jsonText('json', 'seriesId')})`;
      for (const part of chunks(itemIds)) {
        const rows = await all(
          `SELECT type, key, json, seq FROM sync_entities WHERE user_id = ? AND json IS NOT NULL
             AND type IN ('exception', 'alert', 'trackerLink', 'overlay')
             AND ${owner} IN ${marks(part.length)}`,
          ...part,
        );
        out.push(...rows.map(change));
      }
      return out;
    },
    conflictsBetween,
    async addConflict(c: Conflict): Promise<void> {
      await run(
        'INSERT INTO conflicts(user_id, id, seq, type, key, field, kept, lost, device_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        c.id,
        await nextSeq(),
        c.type,
        c.key,
        c.field,
        JSON.stringify(c.kept),
        JSON.stringify(c.lost),
        c.deviceId,
        c.createdAt,
      );
    },
    opResult(opId: string): Promise<Row | undefined> {
      return get('SELECT * FROM sync_ops WHERE user_id = ? AND op_id = ?', opId);
    },
    async saveOpResult(
      opId: string,
      status: string,
      code: string | undefined,
      message: string | undefined,
      now: number,
    ): Promise<void> {
      await run(
        'INSERT INTO sync_ops(user_id, op_id, status, code, message, at) VALUES (?,?,?,?,?,?)',
        opId,
        status,
        code ?? null,
        message ?? null,
        now,
      );
    },
    aliases: async (): Promise<[string, string][]> =>
      (await all('SELECT from_id, to_id FROM sync_aliases WHERE user_id = ?')).map((r) => [
        String(r.from_id),
        String(r.to_id),
      ]),
    async saveAlias(from: string, to: string): Promise<void> {
      await run(
        `INSERT INTO sync_aliases(user_id, from_id, to_id) VALUES (?,?,?)
         ON CONFLICT(user_id, from_id) DO UPDATE SET to_id = excluded.to_id`,
        from,
        to,
      );
    },
    /** Forgets old tombstones and receipts; devices further behind must start over. */
    prune(before: number): Promise<void> {
      return db.transaction(
        async (tx) => {
          const mine = records(tx, userId);
          const r = await tx.get(
            'SELECT MAX(seq) AS s FROM sync_entities WHERE user_id = ? AND json IS NULL AND changed_at < ?',
            [userId, before],
          );
          if (typeof r?.s === 'number') {
            const { pruned } = await mine.cursor();
            await tx.run('UPDATE sync_state SET pruned_seq = ? WHERE user_id = ?', [
              Math.max(pruned, r.s),
              userId,
            ]);
            await tx.run(
              'DELETE FROM sync_entities WHERE user_id = ? AND json IS NULL AND changed_at < ?',
              [userId, before],
            );
          }
          await tx.run('DELETE FROM sync_ops WHERE user_id = ? AND at < ?', [userId, before]);
        },
        { lock: `user:${userId}` },
      );
    },

    /** The counter value the account's data was last wiped at; 0 if it never was. */
    async wipedAt(): Promise<number> {
      const r = await all(
        'SELECT message FROM sync_ops WHERE user_id = ? AND op_id = ?',
        WIPE_MARK,
      );
      return Number(r[0]?.message ?? 0);
    },

    /**
     * Removes everything this account has synced, and makes every device start again: the counters
     * move past what any device holds, so its next pull is answered "start again" and it drops
     * its copy. The sign-in, devices and installed extensions stay.
     */
    async resetData(): Promise<void> {
      await db.transaction(
        async (tx) => {
          const { seq } = await records(tx, userId).cursor();
          for (const table of ['sync_entities', 'sync_ops', 'sync_aliases', 'conflicts']) {
            await tx.run(`DELETE FROM ${table} WHERE user_id = ?`, [userId]);
          }
          await tx.run(
            `INSERT INTO sync_state(user_id, seq, pruned_seq) VALUES (?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET seq = excluded.seq, pruned_seq = excluded.pruned_seq`,
            [userId, seq + 1, seq + 1],
          );
          // Remembered so a device can tell this from an ordinary "start again": it must drop its
          // old data, not keep it. The time is far ahead so the nightly clean-up never removes it.
          await tx.run(
            `INSERT INTO sync_ops(user_id, op_id, status, code, message, at) VALUES (?, ?, 'wiped', NULL, ?, ?)
             ON CONFLICT(user_id, op_id) DO UPDATE SET message = excluded.message`,
            [userId, WIPE_MARK, String(seq + 1), Number.MAX_SAFE_INTEGER],
          );
        },
        { lock: `user:${userId}` },
      );
    },

    // ---- what is coming up --------------------------------------------------------------------
    /**
     * Single events and tasks that start between `from` and `to`, soonest first. Repeating ones are
     * left out: working out their days is the apps' job, not the server's.
     */
    async upcoming(from: number, to: number, limit: number): Promise<Upcoming[]> {
      const found: Upcoming[] = [];
      for (const r of await all(
        "SELECT json FROM sync_entities WHERE user_id = ? AND type = 'item' AND json IS NOT NULL",
      )) {
        const i = JSON.parse(String(r.json)) as Partial<Item>;
        const t = i.temporal;
        if (i.id === undefined || i.title === undefined || t === undefined) continue;
        if (i.deletedAt !== undefined || i.recurrence !== undefined) continue;
        if (i.status === 'completed' || i.status === 'cancelled') continue;
        const startMs =
          t.shape === 'moment'
            ? Date.parse(t.at)
            : t.shape === 'interval'
              ? Date.parse(t.start)
              : Date.parse(`${t.startDate}T00:00:00Z`);
        const endMs = t.shape === 'interval' ? Date.parse(t.end) : null;
        if (!Number.isFinite(startMs) || startMs < from || startMs >= to) continue;
        found.push({
          id: i.id,
          title: i.title,
          startMs,
          endMs,
          allDay: t.shape === 'calendar_period',
          zone: t.shape === 'moment' ? t.zone : t.shape === 'interval' ? t.startZone : 'UTC',
        });
      }
      return found.sort((a, b) => a.startMs - b.startMs).slice(0, limit);
    },

    // ---- devices ------------------------------------------------------------------------------
    devices,
    renameDevice: async (id: string, name: string): Promise<boolean> =>
      (await db.run('UPDATE devices SET name = ? WHERE user_id = ? AND id = ?', [
        name,
        userId,
        id,
      ])) > 0,
    async revokeDevice(id: string, wipe: boolean, now: number): Promise<boolean> {
      return (
        (await db.run(
          'UPDATE devices SET revoked_at = ?, wipe = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL',
          [now, wipe ? 1 : 0, userId, id],
        )) > 0
      );
    },

    // ---- extensions ---------------------------------------------------------------------------
    installations,
    async putInstallation(id: string, data: unknown, now: number): Promise<void> {
      await run(
        `INSERT INTO installations(user_id, id, json, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(user_id, id) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`,
        id,
        JSON.stringify(data),
        now,
      );
    },
    removeInstallation: async (id: string): Promise<boolean> =>
      (await run('DELETE FROM installations WHERE user_id = ? AND id = ?', id)) > 0,
    /** One device at a time runs a given background job (decision K6). */
    lease(
      installationId: string,
      jobId: string,
      deviceId: string,
      now: number,
      ttlMs: number,
    ): Promise<{ granted: boolean; holder: string; expiresAt: number }> {
      return db.transaction(
        async (tx) => {
          const r = await tx.get(
            'SELECT device_id, expires_at FROM job_leases WHERE user_id = ? AND installation_id = ? AND job_id = ?',
            [userId, installationId, jobId],
          );
          if (r !== undefined && r.device_id !== deviceId && Number(r.expires_at) > now) {
            return { granted: false, holder: String(r.device_id), expiresAt: Number(r.expires_at) };
          }
          await tx.run(
            `INSERT INTO job_leases(user_id, installation_id, job_id, device_id, expires_at) VALUES (?,?,?,?,?)
             ON CONFLICT(user_id, installation_id, job_id)
             DO UPDATE SET device_id = excluded.device_id, expires_at = excluded.expires_at`,
            [userId, installationId, jobId, deviceId, now + ttlMs],
          );
          return { granted: true, holder: deviceId, expiresAt: now + ttlMs };
        },
        { lock: `user:${userId}` },
      );
    },

    // ---- files --------------------------------------------------------------------------------
    async file(sha256: string): Promise<{ size: number; mime: string } | undefined> {
      const r = await get('SELECT size, mime FROM files WHERE user_id = ? AND sha256 = ?', sha256);
      return r === undefined ? undefined : { size: Number(r.size), mime: String(r.mime) };
    },
    fileHashes: async (): Promise<string[]> =>
      (await all('SELECT sha256 FROM files WHERE user_id = ?')).map((r) => String(r.sha256)),
    filesBytes: async (): Promise<number> =>
      Number(
        (await get('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE user_id = ?'))?.n ?? 0,
      ),
    async addFile(sha256: string, size: number, mime: string, now: number): Promise<void> {
      await run(
        'INSERT INTO files(user_id, sha256, size, mime, created_at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
        sha256,
        size,
        mime,
        now,
      );
    },

    // ---- AI usage -----------------------------------------------------------------------------
    aiRequests: async (day: string, bucket: string): Promise<number> =>
      Number(
        (
          await get(
            'SELECT requests FROM ai_usage WHERE user_id = ? AND day = ? AND bucket = ?',
            day,
            bucket,
          )
        )?.requests ?? 0,
      ),
    /** Takes one unit of a day's allowance; the units left, or undefined when none were. */
    aiCharge(day: string, bucket: string, limit: number): Promise<number | undefined> {
      return db.transaction(
        async (tx) => {
          const r = await tx.get(
            'SELECT requests FROM ai_usage WHERE user_id = ? AND day = ? AND bucket = ?',
            [userId, day, bucket],
          );
          const used = Number(r?.requests ?? 0);
          if (used >= limit) return undefined;
          await tx.run(
            `INSERT INTO ai_usage(user_id, day, bucket, requests) VALUES (?,?,?,1)
             ON CONFLICT(user_id, day, bucket) DO UPDATE SET requests = ai_usage.requests + 1`,
            [userId, day, bucket],
          );
          return limit - used - 1;
        },
        { lock: `user:${userId}` },
      );
    },
    async aiRecord(
      day: string,
      bucket: string,
      requests: number,
      input: number,
      output: number,
    ): Promise<void> {
      await run(
        `INSERT INTO ai_usage(user_id, day, bucket, requests, input_tokens, output_tokens) VALUES (?,?,?,?,?,?)
         ON CONFLICT(user_id, day, bucket) DO UPDATE SET requests = ai_usage.requests + excluded.requests,
           input_tokens = ai_usage.input_tokens + excluded.input_tokens,
           output_tokens = ai_usage.output_tokens + excluded.output_tokens`,
        day,
        bucket,
        requests,
        input,
        output,
      );
    },
    aiUsage: (day: string): Promise<Row[]> =>
      all(
        'SELECT bucket, requests, input_tokens, output_tokens FROM ai_usage WHERE user_id = ? AND day = ?',
        day,
      ),
    /** Counts a model call within one turn; returns the call number, or undefined if it is over. */
    aiTurn(
      turnId: string,
      now: number,
      maxCalls: number,
      maxMs: number,
    ): Promise<number | undefined> {
      return db.transaction(
        async (tx) => {
          const r = await tx.get(
            'SELECT calls, started_at FROM ai_turns WHERE user_id = ? AND turn_id = ?',
            [userId, turnId],
          );
          const calls = Number(r?.calls ?? 0) + 1;
          if (calls > maxCalls || (r !== undefined && now - Number(r.started_at) > maxMs)) {
            return undefined;
          }
          await tx.run(
            `INSERT INTO ai_turns(user_id, turn_id, calls, started_at) VALUES (?,?,?,?)
             ON CONFLICT(user_id, turn_id) DO UPDATE SET calls = excluded.calls, started_at = excluded.started_at`,
            [userId, turnId, calls, Number(r?.started_at ?? now)],
          );
          return calls;
        },
        { lock: `user:${userId}` },
      );
    },

    // ---- account ------------------------------------------------------------------------------
    async exportData() {
      const entities = (
        await all(
          'SELECT type, key, json, seq FROM sync_entities WHERE user_id = ? AND json IS NOT NULL ORDER BY seq',
        )
      ).map(change);
      return {
        entities,
        conflicts: await conflictsBetween(0, (await state()).seq),
        installations: await installations(),
        devices: await devices(),
        conversations: (
          await all(
            'SELECT json FROM assistant_threads WHERE user_id = ? AND json IS NOT NULL ORDER BY changed_at',
          )
        ).map((r) => JSON.parse(String(r.json)) as unknown),
        files: await all('SELECT sha256, size, mime FROM files WHERE user_id = ?'),
      };
    },
    /** Where the person put their tabs: one document, replaced as a whole (prompt 15 §8). */
    layout,
    async saveLayout(document: unknown): Promise<number> {
      const r = await get(
        `INSERT INTO user_layout(user_id, json, rev) VALUES (?, ?, 1)
         ON CONFLICT(user_id) DO UPDATE SET json = excluded.json, rev = user_layout.rev + 1
         RETURNING rev`,
        JSON.stringify(document),
      );
      return Number(r?.rev);
    },
    /**
     * Assistant conversations, one document each. A deleted one stays as an empty row, so the
     * person's other devices learn to drop it instead of sending it back.
     */
    async chats(): Promise<{ id: string; changedAt: number; deleted: boolean }[]> {
      return (
        await all(
          'SELECT id, changed_at, CASE WHEN json IS NULL THEN 1 ELSE 0 END AS gone FROM assistant_threads WHERE user_id = ? ORDER BY changed_at DESC',
        )
      ).map((r) => ({
        id: String(r.id),
        changedAt: Number(r.changed_at),
        deleted: Number(r.gone) === 1,
      }));
    },
    async chat(id: string): Promise<{ changedAt: number; data: unknown } | undefined> {
      const row = await get(
        'SELECT changed_at, json FROM assistant_threads WHERE user_id = ? AND id = ? AND json IS NOT NULL',
        id,
      );
      return row === undefined
        ? undefined
        : { changedAt: Number(row.changed_at), data: JSON.parse(String(row.json)) as unknown };
    },
    /** Stores a conversation (`null` deletes it) unless a newer change is already there. */
    async saveChat(id: string, changedAt: number, data: unknown): Promise<void> {
      await run(
        `INSERT INTO assistant_threads(user_id, id, changed_at, json) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, id) DO UPDATE SET changed_at = excluded.changed_at, json = excluded.json
         WHERE excluded.changed_at >= assistant_threads.changed_at`,
        id,
        changedAt,
        data === null ? null : JSON.stringify(data),
      );
      await run(
        `DELETE FROM assistant_threads WHERE user_id = ? AND id NOT IN (
           SELECT id FROM assistant_threads WHERE user_id = ? ORDER BY changed_at DESC
           LIMIT ${String(MAX_CHAT_ROWS)})`,
        userId,
      );
    },
    deleteEverything(): Promise<void> {
      return db.transaction(
        async (tx) => {
          for (const table of [
            'devices',
            'refresh_used',
            'auth_codes',
            'sync_state',
            'sync_entities',
            'sync_ops',
            'sync_aliases',
            'conflicts',
            'installations',
            'job_leases',
            'files',
            'ai_usage',
            'ai_turns',
            'user_layout',
            'assistant_threads',
          ]) {
            await tx.run(`DELETE FROM ${table} WHERE user_id = ?`, [userId]);
          }
        },
        { lock: `user:${userId}` },
      );
    },
  };
}

/** One account's data. `transaction` runs a function atomically, with the data of that moment. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
export function forUser(db: Db, userId: string) {
  return {
    ...records(db, userId),
    transaction: <T>(fn: (data: UserRecords) => Promise<T>): Promise<T> =>
      db.transaction((tx) => fn(records(tx, userId)), { lock: `user:${userId}` }),
  };
}

export interface Upcoming {
  readonly id: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly allDay: boolean;
  readonly zone: string;
}

/** One account's data, on a plain connection. */
export type UserData = ReturnType<typeof forUser>;
/** The same, inside a transaction: what a function handed to `transaction` sees. */
export type UserRecords = ReturnType<typeof records>;

/** The few things that span accounts: the AI kill switch and housekeeping. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
export function allUsers(db: Db) {
  return {
    aiRequests: async (day: string): Promise<number> =>
      Number(
        (
          await db.get(
            "SELECT COALESCE(SUM(requests), 0) AS n FROM ai_usage WHERE day = ? AND bucket <> 'voiceLive'",
            [day],
          )
        )?.n ?? 0,
      ),
    async prune(before: number): Promise<void> {
      for (const r of await db.all('SELECT user_id FROM sync_state')) {
        await forUser(db, String(r.user_id)).prune(before);
      }
    },
  };
}
