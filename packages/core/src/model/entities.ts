/**
 * The other entities (prompt 02 §4 and §7): Directory, TrackerLink, Overlay, Alert, SavedView,
 * VirtualFolder.
 */
import { z } from 'zod';
import { limits } from './limits.js';
import { OwnerScopeSchema } from './item.js';
import {
  AlertIdSchema,
  DirectoryIdSchema,
  DurationSchema,
  HexColorSchema,
  InstallationIdSchema,
  InstantSchema,
  ItemIdSchema,
  JsonValueSchema,
  SavedViewIdSchema,
  UserIdSchema,
  VirtualFolderIdSchema,
  lineText,
  multilineText,
} from './primitives.js';

/**
 * Fractional-index sort keys (see `core/tree` `keyBetween`): a head letter encoding the integer
 * part's length, then base-62 digits. `tree.isValidSortKey` does the full check.
 */
export const SortKeySchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[A-Za-z][0-9A-Za-z]+$/, 'Not a fractional index key');

export const DirectoryNameSchema = lineText(1, limits.directoryNameMaxLength).refine(
  (s) => !s.includes('/'),
  'Directory names cannot contain "/"',
);

const ShadeSchema = z
  .object({
    color: HexColorSchema.optional(),
    strength: z.enum(['full', 'pale', 'faint']).optional(),
  })
  .strict();

/** How a directory draws its items by status, where the person changed the automatic look. */
export const ShadesSchema = z
  .object({
    open: ShadeSchema.optional(),
    done: ShadeSchema.optional(),
    dropped: ShadeSchema.optional(),
  })
  .strict();
export type Shades = z.infer<typeof ShadesSchema>;

export const DirectorySchema = z
  .object({
    id: DirectoryIdSchema,
    parentId: DirectoryIdSchema.nullable(),
    name: DirectoryNameSchema,
    kind: z.enum(['normal', 'mount']),
    mountInstallationId: InstallationIdSchema.optional(),
    sortKey: SortKeySchema,
    color: HexColorSchema.optional(),
    shades: ShadesSchema.optional(),
    icon: lineText(1, limits.iconMaxLength).optional(),
    hidden: z.boolean(),
    ownerScope: OwnerScopeSchema,
    revision: z.number().int().min(0),
    createdAt: InstantSchema,
    updatedAt: InstantSchema,
    deletedAt: InstantSchema.optional(),
  })
  .strict()
  .refine((d) => (d.kind === 'mount') === (d.mountInstallationId !== undefined), {
    error: 'Mount directories (and only they) have a mountInstallationId',
    path: ['mountInstallationId'],
  })
  .refine((d) => d.parentId !== d.id, {
    error: 'A directory cannot be its own parent',
    path: ['parentId'],
  });
export type Directory = z.infer<typeof DirectorySchema>;

/** A tracker links items; it does not contain them (decision A7). */
export const TrackerLinkSchema = z
  .object({
    trackerId: ItemIdSchema,
    itemId: ItemIdSchema,
    role: lineText(1, limits.trackerRoleMaxLength).optional(),
    sortKey: SortKeySchema,
  })
  .strict()
  .refine((l) => l.trackerId !== l.itemId, 'A tracker cannot link to itself');
export type TrackerLink = z.infer<typeof TrackerLinkSchema>;

/** Personal customisation of an item the user doesn't own; created lazily (decision A11). */
export const OverlaySchema = z
  .object({
    userId: UserIdSchema,
    itemId: ItemIdSchema,
    directoryId: DirectoryIdSchema.optional(),
    color: HexColorSchema.optional(),
    priority: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
      .optional(),
    personalNotes: multilineText(limits.personalNotesMaxLength).optional(),
    hidden: z.boolean(),
    alertIds: z.array(AlertIdSchema).max(limits.maxAlertsPerItem).optional(),
  })
  .strict();
export type Overlay = z.infer<typeof OverlaySchema>;

/**
 * One value an extension saved on the person's behalf (`storage.synced`). It belongs to the
 * account, not to a device, so it travels with the calendar and survives a sign-out.
 */
export const ExtDataSchema = z
  .object({
    extId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^|]+$/),
    key: z.string().min(1).max(256),
    value: JsonValueSchema,
  })
  .strict();
export type ExtData = z.infer<typeof ExtDataSchema>;

/**
 * An alert is a rule attached to an item (decision A6). A negative relative offset fires before
 * the anchor.
 */
export const AlertTriggerSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('relative'),
      anchor: z.enum(['start', 'end']),
      offset: DurationSchema,
    })
    .strict(),
  z.object({ type: z.literal('absolute'), at: InstantSchema }).strict(),
]);
export type AlertTrigger = z.infer<typeof AlertTriggerSchema>;

export const AlertSchema = z
  .object({
    id: AlertIdSchema,
    itemId: ItemIdSchema,
    trigger: AlertTriggerSchema,
    source: z.enum(['user', 'policy', 'extension']),
    installationId: InstallationIdSchema.optional(),
    channels: z
      .array(z.enum(['desktop', 'mobile']))
      .min(1)
      .refine((c) => new Set(c).size === c.length, 'Channels must be unique'),
    /** Stays until dismissed. */
    persistent: z.boolean(),
    enabled: z.boolean(),
  })
  .strict()
  .refine((a) => (a.source === 'extension') === (a.installationId !== undefined), {
    error: 'Extension alerts (and only they) carry installationId',
    path: ['installationId'],
  });
export type Alert = z.infer<typeof AlertSchema>;

export const SavedViewSchema = z
  .object({
    id: SavedViewIdSchema,
    name: lineText(1, limits.nameMaxLength),
    directorySelection: z.union([z.literal('all'), z.array(DirectoryIdSchema).min(1)]),
    includeDescendants: z.literal(true),
    view: z.enum(['day', 'week', 'ndays', 'month', 'year', 'schedule']),
    nDays: z.number().int().min(limits.savedViewMinDays).max(limits.savedViewMaxDays).optional(),
    query: z.string().max(limits.queryMaxLength).optional(),
  })
  .strict()
  .refine((v) => (v.view === 'ndays') === (v.nDays !== undefined), {
    error: 'nDays is required for (and only for) the ndays view',
    path: ['nDays'],
  });
export type SavedView = z.infer<typeof SavedViewSchema>;

export const VirtualFolderSchema = z
  .object({
    id: VirtualFolderIdSchema,
    name: lineText(1, limits.nameMaxLength),
    query: z.string().min(1).max(limits.queryMaxLength),
    sortKey: SortKeySchema,
  })
  .strict();
export type VirtualFolder = z.infer<typeof VirtualFolderSchema>;
