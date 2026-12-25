/**
 * Convenience constructors for operations, so callers state intent and get consistent
 * metadata and `baseRevision`s.
 */
import type { DeviceId, DirectoryId, OpGroupId, OpId } from '../ids/ids.js';
import type { Alert, Directory, ExtData, Overlay, TrackerLink } from '../model/entities.js';
import type { Item, RecurrenceException } from '../model/item.js';
import type { Grant, Principal } from '../model/principal.js';
import type { Instant } from '../time/time.js';
import { stableEquals } from './equal.js';
import {
  PATCHABLE_DIRECTORY_FIELDS,
  PATCHABLE_ITEM_FIELDS,
  exceptionKey,
  overlayKey,
  extDataKey,
  trackerLinkKey,
  type CascadePayload,
  type DirectoryFields,
  type FieldPatch,
  type ItemFields,
  type Operation,
  type OperationBody,
} from './types.js';

export interface OpContext {
  readonly actor: Principal;
  readonly deviceId: DeviceId;
  readonly groupId: OpGroupId;
  readonly now: Instant;
  readonly newOpId: () => OpId;
}

/**
 * Compares two entities over `keys` and returns the minimal patch, or `undefined` when nothing
 * changed. A key present in only one side is recorded as absent on the other.
 */
export function diffFields<T extends object, F extends object>(
  before: T,
  after: T,
  keys: readonly string[],
): FieldPatch<F> | undefined {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  const absentBefore: string[] = [];
  const absentAfter: string[] = [];
  const bo = before as Record<string, unknown>;
  const ao = after as Record<string, unknown>;
  for (const k of keys) {
    const bv = bo[k];
    const av = ao[k];
    if (stableEquals(bv, av)) continue;
    if (bv === undefined) absentBefore.push(k);
    else b[k] = bv;
    if (av === undefined) absentAfter.push(k);
    else a[k] = av;
  }
  if (
    Object.keys(b).length + Object.keys(a).length + absentBefore.length + absentAfter.length ===
    0
  ) {
    return undefined;
  }
  return {
    before: b as F,
    after: a as F,
    ...(absentBefore.length > 0 ? { absentBefore } : {}),
    ...(absentAfter.length > 0 ? { absentAfter } : {}),
  };
}

/** The item patch between two versions of an item, or `undefined` if nothing patchable changed. */
export function diffItem(before: Item, after: Item): FieldPatch<ItemFields> | undefined {
  return diffFields<Item, ItemFields>(before, after, PATCHABLE_ITEM_FIELDS);
}

export function diffDirectory(
  before: Directory,
  after: Directory,
): FieldPatch<DirectoryFields> | undefined {
  return diffFields<Directory, DirectoryFields>(before, after, PATCHABLE_DIRECTORY_FIELDS);
}

/** Builds operations that share one context (one undo group). */
export class OpBuilder {
  constructor(readonly ctx: OpContext) {}

  private make(
    type: Operation['entity']['type'],
    id: string,
    body: OperationBody,
    baseRevision?: number,
  ): Operation {
    return {
      opId: this.ctx.newOpId(),
      groupId: this.ctx.groupId,
      actor: this.ctx.actor,
      deviceId: this.ctx.deviceId,
      createdAt: this.ctx.now,
      ...(baseRevision === undefined ? {} : { baseRevision }),
      entity: { type, id },
      ...body,
    };
  }

  createItem(item: Item): Operation {
    return this.make('item', item.id, { kind: 'item.create', payload: { item } });
  }
  /** `undefined` when `after` changes nothing patchable. */
  patchItem(before: Item, after: Item): Operation | undefined {
    const payload = diffItem(before, after);
    return payload === undefined
      ? undefined
      : this.make('item', before.id, { kind: 'item.patch', payload }, before.revision);
  }
  deleteItem(item: Item): Operation {
    return this.make(
      'item',
      item.id,
      { kind: 'item.delete', payload: { deletedAt: this.ctx.now } },
      item.revision,
    );
  }
  restoreItem(item: Item): Operation {
    return this.make(
      'item',
      item.id,
      { kind: 'item.restore', payload: { deletedAt: item.deletedAt ?? this.ctx.now } },
      item.revision,
    );
  }
  moveItem(item: Item, to: DirectoryId | null): Operation {
    return this.make(
      'item',
      item.id,
      { kind: 'item.move', payload: { from: item.directoryId, to } },
      item.revision,
    );
  }

  createDirectory(directory: Directory): Operation {
    return this.make('directory', directory.id, {
      kind: 'directory.create',
      payload: { directory },
    });
  }
  renameDirectory(dir: Directory, to: string): Operation {
    return this.make(
      'directory',
      dir.id,
      { kind: 'directory.rename', payload: { from: dir.name, to } },
      dir.revision,
    );
  }
  moveDirectory(dir: Directory, to: DirectoryId | null, toSortKey: string): Operation {
    return this.make(
      'directory',
      dir.id,
      {
        kind: 'directory.move',
        payload: { from: dir.parentId, to, fromSortKey: dir.sortKey, toSortKey },
      },
      dir.revision,
    );
  }
  patchDirectory(before: Directory, after: Directory): Operation | undefined {
    const payload = diffDirectory(before, after);
    return payload === undefined
      ? undefined
      : this.make('directory', before.id, { kind: 'directory.patch', payload }, before.revision);
  }
  /** `plan` comes from `core/tree` `planDelete`. */
  deleteDirectory(
    dir: Directory,
    plan: Pick<CascadePayload, 'directoryIds' | 'itemIds'>,
  ): Operation {
    return this.make(
      'directory',
      dir.id,
      {
        kind: 'directory.delete',
        payload: {
          deletedAt: this.ctx.now,
          directoryIds: plan.directoryIds,
          itemIds: plan.itemIds,
        },
      },
      dir.revision,
    );
  }
  /** `plan` comes from `core/tree` `planRestore`. */
  restoreDirectory(
    dir: Directory,
    plan: Pick<CascadePayload, 'directoryIds' | 'itemIds'> & {
      reparentToRoot?: boolean;
      renameTo?: string;
    },
  ): Operation {
    const stamp = dir.deletedAt ?? this.ctx.now;
    return this.make(
      'directory',
      dir.id,
      {
        kind: 'directory.restore',
        payload: {
          deletedAt: stamp,
          directoryIds: plan.directoryIds,
          itemIds: plan.itemIds,
          ...(plan.reparentToRoot === true ? { move: { from: dir.parentId, to: null } } : {}),
          ...(plan.renameTo === undefined ? {} : { rename: { from: dir.name, to: plan.renameTo } }),
        },
      },
      dir.revision,
    );
  }

  upsertException(before: RecurrenceException | null, after: RecurrenceException): Operation {
    return this.make('exception', exceptionKey(after), {
      kind: 'exception.upsert',
      payload: { before, after },
    });
  }
  removeException(entity: RecurrenceException): Operation {
    return this.make('exception', exceptionKey(entity), {
      kind: 'exception.remove',
      payload: { entity },
    });
  }
  upsertAlert(before: Alert | null, after: Alert): Operation {
    return this.make('alert', after.id, { kind: 'alert.upsert', payload: { before, after } });
  }
  removeAlert(entity: Alert): Operation {
    return this.make('alert', entity.id, { kind: 'alert.remove', payload: { entity } });
  }
  setGrant(before: Grant | null, after: Grant): Operation {
    return this.make('grant', after.id, { kind: 'grant.set', payload: { before, after } });
  }
  removeGrant(entity: Grant): Operation {
    return this.make('grant', entity.id, { kind: 'grant.remove', payload: { entity } });
  }
  setTrackerLink(before: TrackerLink | null, after: TrackerLink): Operation {
    return this.make('trackerLink', trackerLinkKey(after), {
      kind: 'trackerLink.set',
      payload: { before, after },
    });
  }
  removeTrackerLink(entity: TrackerLink): Operation {
    return this.make('trackerLink', trackerLinkKey(entity), {
      kind: 'trackerLink.remove',
      payload: { entity },
    });
  }
  upsertOverlay(before: Overlay | null, after: Overlay): Operation {
    return this.make('overlay', overlayKey(after), {
      kind: 'overlay.upsert',
      payload: { before, after },
    });
  }
  removeOverlay(entity: Overlay): Operation {
    return this.make('overlay', overlayKey(entity), {
      kind: 'overlay.remove',
      payload: { entity },
    });
  }
  setExtData(before: ExtData | null, after: ExtData): Operation {
    return this.make('extData', extDataKey(after), {
      kind: 'extData.set',
      payload: { before, after },
    });
  }
  removeExtData(entity: ExtData): Operation {
    return this.make('extData', extDataKey(entity), {
      kind: 'extData.remove',
      payload: { entity },
    });
  }
}
