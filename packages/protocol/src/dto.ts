/** Wire shapes shared by methods (prompt 06 §3.4). */
import { z } from 'zod';
import { ItemSchema } from '@synqroy/core';

const base = ItemSchema.pick({
  title: true,
  description: true,
  location: true,
  url: true,
  semanticType: true,
  temporal: true,
  recurrence: true,
  availability: true,
  priority: true,
  status: true,
  tags: true,
  color: true,
  directoryId: true,
});

const metadataValue = z.record(z.string().max(64), z.unknown());

/** What an extension may supply when creating an item. The host fills everything else. */
export const ItemInputSchema = base
  .partial()
  .required({ title: true, temporal: true })
  .extend({
    externalId: z.string().min(1).max(1024).optional(),
    /** Written into the extension's own namespace only. */
    metadata: metadataValue.optional(),
    metadataVisibility: z.enum(['private', 'public']).optional(),
    /** Ask for the implicit manager grant (`managedBy`). */
    managed: z.boolean().optional(),
    /** Only this extension may change the item's time and details. Needs `items.lock`. */
    locked: z.boolean().optional(),
  })
  .strict();
export type ItemInput = z.infer<typeof ItemInputSchema>;

/** One event of a provided set. `id` is the extension's own, stable from one run to the next. */
export const ProvidedEventSchema = base
  .omit({ directoryId: true, status: true, priority: true })
  .partial()
  .required({ title: true, temporal: true })
  .extend({
    id: z.string().min(1).max(512),
    /** One of the places listed in the manifest: where the person wants these events to go. */
    place: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    /** Ticks or unticks the event in Directories; absent leaves the box as it is. */
    checked: z.boolean().optional(),
  })
  .strict();
export type ProvidedEvent = z.infer<typeof ProvidedEventSchema>;

export const ProvidedResultSchema = z.object({
  added: z.number(),
  updated: z.number(),
  removed: z.number(),
  unchanged: z.number(),
  /** An empty list arrived where there were events, so the old ones were kept. */
  keptPrevious: z.boolean(),
  /** Events the person put in the Trash, which stay there unless `bringBack` was asked for. */
  trashed: z.number(),
});
export type ProvidedResult = z.infer<typeof ProvidedResultSchema>;

/** Partial update. `null` clears an optional field. */
export const ItemPatchSchema = z
  .object({
    title: base.shape.title.optional(),
    description: base.shape.description.nullable().optional(),
    location: base.shape.location.nullable().optional(),
    url: base.shape.url.nullable().optional(),
    semanticType: base.shape.semanticType.optional(),
    temporal: base.shape.temporal.optional(),
    recurrence: base.shape.recurrence.nullable().optional(),
    availability: base.shape.availability.optional(),
    priority: base.shape.priority.optional(),
    status: base.shape.status.optional(),
    tags: base.shape.tags.optional(),
    color: base.shape.color.nullable().optional(),
    metadata: metadataValue.optional(),
    metadataVisibility: z.enum(['private', 'public']).optional(),
    locked: z.boolean().optional(),
  })
  .strict();
export type ItemPatch = z.infer<typeof ItemPatchSchema>;

export const QueryOptionsSchema = z
  .object({
    window: z
      .object({ start: z.string().max(40), end: z.string().max(40) })
      .strict()
      .optional(),
    directoryIds: z.array(z.string().max(64)).max(200).optional(),
    includeDescendants: z.boolean().optional(),
    filter: z.string().max(500).optional(),
    managedOnly: z.boolean().optional(),
    semanticTypes: z.array(z.string().max(32)).max(20).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export type QueryOptions = z.infer<typeof QueryOptionsSchema>;

export const UpsertManyResultSchema = z.object({
  created: z.array(z.string()),
  updated: z.array(z.string()),
  unchanged: z.array(z.string()),
  failed: z.array(
    z.object({ index: z.number(), error: z.object({ code: z.string(), message: z.string() }) }),
  ),
});
export type UpsertManyResult = z.infer<typeof UpsertManyResultSchema>;
