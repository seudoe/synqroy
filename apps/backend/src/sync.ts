/** Server side of sync (prompt 08 §5): apply a device's changes, hand out what is new. */
import { log } from './log.js';
import {
  limits,
  type Directory,
  type EntityType,
  type ExtData,
  type Item,
  type Operation,
} from '@synqroy/core';
import {
  type Change,
  mergeOp,
  type Merged,
  parseOperation,
  type PullPage,
  type PushResult,
  type PushStatus,
  type SyncView,
} from '@synqroy/sync';
import { randomUUID } from 'node:crypto';
import { isValidEntity, type Lookups, type UserData, type UserRecords } from './data/user.js';

/** Points an operation at the item that survived when two devices created the same thing. */
function redirect(op: Operation, aliases: readonly [string, string][]): Operation {
  if (aliases.length === 0 || op.kind === 'item.create') return op;
  let text = JSON.stringify(op);
  for (const [from, to] of aliases) {
    if (!text.includes(from)) continue;
    text = text.replaceAll(`"${from}"`, `"${to}"`).replaceAll(`"${from}|`, `"${to}|`);
  }
  return JSON.parse(text) as Operation;
}

/** The entities an operation changed on the device that made it. */
function named(op: Operation): [EntityType, string][] {
  const list: [EntityType, string][] = [[op.entity.type, op.entity.id]];
  if (op.kind === 'directory.delete' || op.kind === 'directory.restore') {
    for (const id of op.payload.directoryIds) list.push(['directory', id]);
    for (const id of op.payload.itemIds) list.push(['item', id]);
  }
  return list;
}

/** The merge asks for what it needs and is run again once that has been fetched. */
class Missing extends Error {
  constructor(readonly fetch: () => Promise<void>) {
    super('data for the merge is not loaded yet');
  }
}

/**
 * `mergeOp` is a plain function that reads the account through a synchronous view, because the
 * apps use it too. A database cannot answer synchronously, so the view answers from what is
 * loaded, says what is missing, and the merge (which changes nothing until it is done) runs again.
 */
export async function merged(lookups: Lookups, op: Operation): Promise<Merged> {
  const entities = new Map<string, object | undefined>();
  const inFolder = new Map<string, Item[]>();
  const external = new Map<string, Item | undefined>();
  let folders: Directory[] | undefined;
  const need = <T>(has: boolean, load: () => Promise<void>, value: () => T): T => {
    if (!has) throw new Missing(load);
    return value();
  };
  const view: SyncView = {
    get(type, key) {
      const id = `${type}\n${key}`;
      return need(
        entities.has(id),
        async () => {
          entities.set(id, await lookups.entity(type, key));
        },
        () => entities.get(id),
      );
    },
    directories: () =>
      need(
        folders !== undefined,
        async () => {
          folders = await lookups.directories();
        },
        () => folders ?? [],
      ),
    itemsIn(ids) {
      const wanted = [...ids];
      return wanted.flatMap((id) =>
        need(
          inFolder.has(id),
          async () => {
            inFolder.set(id, await lookups.itemsInDirectory(id));
          },
          () => inFolder.get(id) ?? [],
        ),
      );
    },
    findExternal(extensionId, externalId) {
      const id = `${extensionId}\n${externalId}`;
      return need(
        external.has(id),
        async () => {
          external.set(id, await lookups.findExternal(extensionId, externalId));
        },
        () => external.get(id),
      );
    },
  };
  for (;;) {
    try {
      return mergeOp(view, op);
    } catch (error) {
      if (!(error instanceof Missing)) throw error;
      await error.fetch();
    }
  }
}

/** The JSON text adds a little to what a device counts, so the server allows that much more. */
const SERVER_MARGIN = 1.25;

/** Why a save for an extension cannot be kept, or undefined. The device checks first; this is the guard. */
async function extDataProblem(
  user: UserRecords,
  writes: readonly { type: EntityType; key: string; entity: object | null }[],
): Promise<string | undefined> {
  for (const w of writes) {
    if (w.type !== 'extData' || w.entity === null) continue;
    const e = w.entity as ExtData;
    const size = Buffer.byteLength(JSON.stringify(e.value)) + Buffer.byteLength(e.key);
    if (size > limits.extDataValueMaxBytes * SERVER_MARGIN)
      return 'That value is too large to keep.';
    const mine = await user.extDataBytes(e.extId, w.key);
    if (mine + size > limits.extDataPerExtensionMaxBytes * SERVER_MARGIN) {
      return 'This extension has used all of the data it may keep.';
    }
    if ((await user.extDataBytes()) + size > limits.extDataPerAccountMaxBytes) {
      return 'This account has used all of the extension data it may keep.';
    }
  }
  return undefined;
}

async function applyOne(
  user: UserRecords,
  deviceId: string,
  op: Operation,
  now: number,
): Promise<PushResult> {
  const seen = await user.opResult(op.opId);
  if (seen !== undefined) {
    return {
      opId: op.opId,
      status: String(seen.status) as PushStatus,
      ...(typeof seen.code === 'string' ? { code: seen.code } : {}),
      ...(typeof seen.message === 'string' ? { message: seen.message } : {}),
    };
  }
  const target = redirect(op, await user.aliases());
  let outcome = await merged(user.lookups, target);
  const invalid = outcome.writes.find((w) => w.entity !== null && !isValidEntity(w.type, w.entity));
  if (invalid !== undefined) {
    outcome = {
      status: 'rejected',
      writes: [],
      conflicts: [],
      code: 'VALIDATION',
      message: `The ${invalid.type} is not valid.`,
    };
  }
  const tooMuch =
    outcome.status === 'rejected' ? undefined : await extDataProblem(user, outcome.writes);
  if (tooMuch !== undefined) {
    outcome = { status: 'rejected', writes: [], conflicts: [], code: 'QUOTA', message: tooMuch };
  }
  for (const w of outcome.writes) await user.put(w, now);
  if (outcome.alias !== undefined) await user.saveAlias(outcome.alias.from, outcome.alias.to);
  for (const c of outcome.conflicts) {
    await user.addConflict({ ...c, id: randomUUID(), deviceId, createdAt: op.createdAt });
  }
  // The sender applied this change to its own copy. Send back everything it named that the
  // server did not just write, so a different outcome here reaches that device too.
  const written = new Set(outcome.writes.map((w) => `${w.type} ${w.key}`));
  for (const [type, key] of named(target)) {
    if (!written.has(`${type} ${key}`)) await user.resend(type, key);
  }
  await user.saveOpResult(op.opId, outcome.status, outcome.code, outcome.message, now);
  return {
    opId: op.opId,
    status: outcome.status,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    ...(outcome.message === undefined ? {} : { message: outcome.message }),
  };
}

/** One transaction per operation: a bad one is reported and the rest still apply. */
export async function push(
  user: UserData,
  deviceId: string,
  ops: readonly unknown[],
  now: number,
): Promise<PushResult[]> {
  const results: PushResult[] = [];
  for (const raw of ops) {
    const op = parseOperation(raw);
    if (op === undefined) {
      const opId = (raw as { opId?: unknown } | null)?.opId;
      results.push({
        opId: typeof opId === 'string' ? opId : '',
        status: 'rejected',
        code: 'VALIDATION',
        message: 'The change is not in a known format.',
      });
      continue;
    }
    try {
      results.push(await user.transaction((mine) => applyOne(mine, deviceId, op, now)));
    } catch (error) {
      log('sync: could not apply an operation', op.kind, error);
      results.push({
        opId: op.opId,
        status: 'rejected',
        code: 'INTERNAL',
        message: 'The server could not apply this change.',
      });
    }
  }
  return results;
}

/**
 * A page also carries what its entries lean on (their item, folders, reminders), because the device
 * may not have it: it can be on a later page, or gone since the device emptied its trash.
 */
async function withRelated(user: UserData, page: readonly Change[]): Promise<Change[]> {
  const out = new Map(page.map((c) => [`${c.type} ${c.key}`, c]));
  const add = (more: readonly Change[]): void => {
    for (const c of more) if (!out.has(`${c.type} ${c.key}`)) out.set(`${c.type} ${c.key}`, c);
  };
  const field = (c: Change, name: string): string | undefined => {
    const value = (c.entity as Record<string, unknown> | null)?.[name];
    return typeof value === 'string' ? value : undefined;
  };
  const found = (name: string, changes: Iterable<Change>): string[] => [
    ...new Set([...changes].flatMap((c) => field(c, name) ?? [])),
  ];

  add(await user.currentOf('item', [...found('itemId', page), ...found('seriesId', page)]));
  const items = [...out.values()].filter((c) => c.type === 'item' && c.entity !== null);
  add(await user.recordsOf(items.map((c) => c.key)));
  let wanted = [...found('directoryId', items), ...found('parentId', page)];
  while (wanted.length > 0) {
    const folders = await user.currentOf('directory', wanted);
    add(folders);
    wanted = found('parentId', folders).filter((id) => !out.has(`directory ${id}`));
  }
  return [...out.values()];
}

export async function pull(
  user: UserData,
  cursor: number,
  limit: number,
): Promise<PullPage | 'resync' | 'wiped'> {
  const { seq, pruned } = await user.cursor();
  // A cursor from the future means the server's data was replaced.
  if ((cursor > 0 && cursor < pruned) || cursor > seq) {
    // After the account's data was deleted on purpose a device must drop its copy, not keep it.
    return cursor > 0 && cursor < (await user.wipedAt()) ? 'wiped' : 'resync';
  }
  const rows = await user.changesAfter(cursor, limit + 1);
  const hasMore = rows.length > limit;
  const changes = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (changes.at(-1)?.seq ?? cursor) : seq;
  return {
    changes: await withRelated(user, changes),
    conflicts: await user.conflictsBetween(cursor, nextCursor),
    nextCursor,
    hasMore,
  };
}
