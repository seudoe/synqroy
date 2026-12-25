/**
 * Operations (prompt 02 §13.1): the single vocabulary for changing data. Every write in every app
 * (UI, extension, AI, import, sync) is an `Operation` applied through one pipeline.
 */
import type { DeviceId, DirectoryId, ItemId, OpGroupId, OpId } from '../ids/ids.js';
import type { Alert, Directory, ExtData, Overlay, TrackerLink } from '../model/entities.js';
import type { Item, RecurrenceException } from '../model/item.js';
import type { Grant, Principal } from '../model/principal.js';
import type { Instant } from '../time/time.js';

/** Item fields an `item.patch` may change. Location in the tree is `item.move`; lifecycle is delete/restore. */
export const PATCHABLE_ITEM_FIELDS = [
  'title',
  'description',
  'location',
  'url',
  'semanticType',
  'temporal',
  'recurrence',
  'availability',
  'priority',
  'status',
  'tags',
  'color',
  'estimatedEffort',
  'actual',
  'managedBy',
  'syncMode',
  'locked',
  'hidden',
  'source',
  'metadata',
] as const;
export type ItemField = (typeof PATCHABLE_ITEM_FIELDS)[number];
export type ItemFields = Partial<Pick<Item, ItemField>>;

export const PATCHABLE_DIRECTORY_FIELDS = [
  'color',
  'shades',
  'icon',
  'hidden',
  'kind',
  'mountInstallationId',
] as const;
export type DirectoryField = (typeof PATCHABLE_DIRECTORY_FIELDS)[number];
export type DirectoryFields = Partial<Pick<Directory, DirectoryField>>;

/**
 * Changed fields only. A key listed in `absentAfter` is removed by the patch (`absentBefore`:
 * it was absent before), because JSON cannot carry `undefined`.
 */
export interface FieldPatch<F> {
  readonly before: F;
  readonly after: F;
  readonly absentBefore?: readonly string[];
  readonly absentAfter?: readonly string[];
}

export interface Upsert<T> {
  readonly before: T | null;
  readonly after: T;
}
export interface Removal<T> {
  readonly entity: T;
}

/**
 * Deleting or restoring a directory covers its descendants and the items inside them. The lists
 * are explicit so the reducer is deterministic. `move`/`rename` re-home the root directory
 * (restore re-parenting to the root, or a de-duplicated name) and are swapped on invert.
 */
export interface CascadePayload {
  readonly deletedAt: Instant;
  readonly directoryIds: readonly DirectoryId[];
  readonly itemIds: readonly ItemId[];
  readonly move?: { readonly from: DirectoryId | null; readonly to: DirectoryId | null };
  readonly rename?: { readonly from: string; readonly to: string };
}

export type EntityType =
  'item' | 'directory' | 'exception' | 'alert' | 'grant' | 'trackerLink' | 'overlay' | 'extData';

export interface EntityRef {
  readonly type: EntityType;
  readonly id: string;
}

export interface OpMeta {
  readonly opId: OpId;
  readonly groupId: OpGroupId;
  readonly actor: Principal;
  readonly deviceId: DeviceId;
  readonly createdAt: Instant;
  /** The entity revision the author saw; a mismatch is `REVISION_CONFLICT`. */
  readonly baseRevision?: number;
}

export type OperationBody =
  | { readonly kind: 'item.create'; readonly payload: { readonly item: Item } }
  | { readonly kind: 'item.patch'; readonly payload: FieldPatch<ItemFields> }
  | { readonly kind: 'item.delete'; readonly payload: { readonly deletedAt: Instant } }
  | { readonly kind: 'item.restore'; readonly payload: { readonly deletedAt: Instant } }
  | {
      readonly kind: 'item.move';
      readonly payload: { readonly from: DirectoryId | null; readonly to: DirectoryId | null };
    }
  | { readonly kind: 'directory.create'; readonly payload: { readonly directory: Directory } }
  | {
      readonly kind: 'directory.rename';
      readonly payload: { readonly from: string; readonly to: string };
    }
  | {
      readonly kind: 'directory.move';
      readonly payload: {
        readonly from: DirectoryId | null;
        readonly to: DirectoryId | null;
        readonly fromSortKey: string;
        readonly toSortKey: string;
      };
    }
  | { readonly kind: 'directory.patch'; readonly payload: FieldPatch<DirectoryFields> }
  | { readonly kind: 'directory.delete'; readonly payload: CascadePayload }
  | { readonly kind: 'directory.restore'; readonly payload: CascadePayload }
  | { readonly kind: 'exception.upsert'; readonly payload: Upsert<RecurrenceException> }
  | { readonly kind: 'exception.remove'; readonly payload: Removal<RecurrenceException> }
  | { readonly kind: 'alert.upsert'; readonly payload: Upsert<Alert> }
  | { readonly kind: 'alert.remove'; readonly payload: Removal<Alert> }
  | { readonly kind: 'grant.set'; readonly payload: Upsert<Grant> }
  | { readonly kind: 'grant.remove'; readonly payload: Removal<Grant> }
  | { readonly kind: 'trackerLink.set'; readonly payload: Upsert<TrackerLink> }
  | { readonly kind: 'trackerLink.remove'; readonly payload: Removal<TrackerLink> }
  | { readonly kind: 'overlay.upsert'; readonly payload: Upsert<Overlay> }
  | { readonly kind: 'overlay.remove'; readonly payload: Removal<Overlay> }
  | { readonly kind: 'extData.set'; readonly payload: Upsert<ExtData> }
  | { readonly kind: 'extData.remove'; readonly payload: Removal<ExtData> };

export type OperationKind = OperationBody['kind'];

export type Operation = OpMeta & { readonly entity: EntityRef } & OperationBody;

/** The in-memory reference model the SQL implementations are tested against. */
export interface OpsState {
  readonly items: ReadonlyMap<string, Item>;
  readonly directories: ReadonlyMap<string, Directory>;
  readonly exceptions: ReadonlyMap<string, RecurrenceException>;
  readonly alerts: ReadonlyMap<string, Alert>;
  readonly grants: ReadonlyMap<string, Grant>;
  readonly trackerLinks: ReadonlyMap<string, TrackerLink>;
  readonly overlays: ReadonlyMap<string, Overlay>;
  readonly extData: ReadonlyMap<string, ExtData>;
}

export const exceptionKey = (e: Pick<RecurrenceException, 'seriesId' | 'recurrenceId'>): string =>
  `${e.seriesId}|${e.recurrenceId}`;
export const trackerLinkKey = (l: Pick<TrackerLink, 'trackerId' | 'itemId'>): string =>
  `${l.trackerId}|${l.itemId}`;
export const overlayKey = (o: Pick<Overlay, 'userId' | 'itemId'>): string =>
  `${o.userId}|${o.itemId}`;
/** `extId|key`: an extension id never holds a `|`, so the first one ends the id. */
export const extDataKey = (d: Pick<ExtData, 'extId' | 'key'>): string => `${d.extId}|${d.key}`;
export const splitExtDataKey = (k: string): { extId: string; key: string } => {
  const at = k.indexOf('|');
  return { extId: k.slice(0, at), key: k.slice(at + 1) };
};

export function emptyState(): OpsState {
  return {
    items: new Map(),
    directories: new Map(),
    exceptions: new Map(),
    alerts: new Map(),
    grants: new Map(),
    trackerLinks: new Map(),
    overlays: new Map(),
    extData: new Map(),
  };
}
