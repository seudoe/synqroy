/**
 * What travels between a device and the server. The server never trusts a client: every operation
 * is parsed here, and the entities it produces are validated again with the core schemas.
 */
import {
  DirectoryIdSchema,
  InstantSchema,
  PATCHABLE_DIRECTORY_FIELDS,
  PATCHABLE_ITEM_FIELDS,
  PrincipalSchema,
  type EntityType,
  type Operation,
} from '@synqroy/core';
import { z } from 'zod';

export const ENTITY_TYPES = [
  'directory',
  'item',
  'exception',
  'alert',
  'grant',
  'trackerLink',
  'overlay',
  'extData',
] as const satisfies readonly EntityType[];

export const MAX_OPS_PER_PUSH = 500;
export const MAX_PUSH_BYTES = 1024 * 1024;
export const MAX_PULL_LIMIT = 1000;

const id = z.string().min(1).max(600);
const entity = z.record(z.string(), z.unknown());
const entityWithId = z.looseObject({ id });
const directoryRef = DirectoryIdSchema.nullable();

const patch = (fields: readonly string[]) => {
  const keys = z.array(z.enum(fields as [string, ...string[]]));
  const values = z.partialRecord(z.enum(fields as [string, ...string[]]), z.unknown());
  return z
    .object({
      before: values,
      after: values,
      absentBefore: keys.optional(),
      absentAfter: keys.optional(),
    })
    .strict();
};

const cascade = z
  .object({
    deletedAt: InstantSchema,
    directoryIds: z.array(DirectoryIdSchema).max(5000),
    itemIds: z.array(id).max(100_000),
    move: z.object({ from: directoryRef, to: directoryRef }).strict().optional(),
    rename: z
      .object({ from: z.string(), to: z.string().min(1).max(255) })
      .strict()
      .optional(),
  })
  .strict();

const upsert = z.object({ before: entity.nullable(), after: entity }).strict();
const removal = z.object({ entity }).strict();

const meta = {
  opId: id,
  groupId: id,
  actor: PrincipalSchema,
  deviceId: id,
  createdAt: InstantSchema,
  baseRevision: z.number().int().nonnegative().optional(),
};

const op = <K extends string, P extends z.ZodType>(
  kind: K,
  type: (typeof ENTITY_TYPES)[number],
  payload: P,
) =>
  z
    .object({
      ...meta,
      entity: z.object({ type: z.literal(type), id }).strict(),
      kind: z.literal(kind),
      payload,
    })
    .strict();

export const OperationSchema = z.discriminatedUnion('kind', [
  op('item.create', 'item', z.object({ item: entityWithId }).strict()),
  op('item.patch', 'item', patch(PATCHABLE_ITEM_FIELDS)),
  op('item.delete', 'item', z.object({ deletedAt: InstantSchema }).strict()),
  op('item.restore', 'item', z.object({ deletedAt: InstantSchema }).strict()),
  op('item.move', 'item', z.object({ from: directoryRef, to: directoryRef }).strict()),
  op('directory.create', 'directory', z.object({ directory: entityWithId }).strict()),
  op('directory.rename', 'directory', z.object({ from: z.string(), to: z.string() }).strict()),
  op(
    'directory.move',
    'directory',
    z.object({ from: directoryRef, to: directoryRef, fromSortKey: id, toSortKey: id }).strict(),
  ),
  op('directory.patch', 'directory', patch(PATCHABLE_DIRECTORY_FIELDS)),
  op('directory.delete', 'directory', cascade),
  op('directory.restore', 'directory', cascade),
  op('exception.upsert', 'exception', upsert),
  op('exception.remove', 'exception', removal),
  op('alert.upsert', 'alert', upsert),
  op('alert.remove', 'alert', removal),
  op('grant.set', 'grant', upsert),
  op('grant.remove', 'grant', removal),
  op('trackerLink.set', 'trackerLink', upsert),
  op('trackerLink.remove', 'trackerLink', removal),
  op('overlay.upsert', 'overlay', upsert),
  op('overlay.remove', 'overlay', removal),
  op('extData.set', 'extData', upsert),
  op('extData.remove', 'extData', removal),
]);

export function parseOperation(value: unknown): Operation | undefined {
  const r = OperationSchema.safeParse(value);
  return r.success ? (r.data as unknown as Operation) : undefined;
}

export const PushRequestSchema = z
  .object({ ops: z.array(z.unknown()).max(MAX_OPS_PER_PUSH) })
  .strict();

export type PushStatus = 'applied' | 'conflict_applied' | 'conflict_rejected' | 'rejected';

export interface PushResult {
  readonly opId: string;
  readonly status: PushStatus;
  readonly code?: string;
  readonly message?: string;
}

/** The latest state of one entity; `null` means it is gone. */
export interface Change {
  readonly type: EntityType;
  readonly key: string;
  readonly entity: object | null;
  readonly seq: number;
}

/** A value that another change replaced, kept so nothing is lost silently. */
export interface Conflict {
  readonly id: string;
  readonly type: EntityType;
  readonly key: string;
  readonly field: string;
  readonly kept: unknown;
  readonly lost: unknown;
  readonly deviceId: string;
  readonly createdAt: string;
}

export interface PullPage {
  readonly changes: readonly Change[];
  readonly conflicts: readonly Conflict[];
  readonly nextCursor: number;
  readonly hasMore: boolean;
}
