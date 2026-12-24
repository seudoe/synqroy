/** The shapes extensions work with. Ids, instants and zones are plain strings. */

/** An exact instant, ISO 8601 in UTC, for example `2026-01-26T09:30:00Z`. */
export type Instant = string;
/** A calendar date, `YYYY-MM-DD`. */
export type PlainDate = string;
/** An IANA time zone, for example `Asia/Kolkata`. */
export type Zone = string;

/** When an item happens. Build one with the `time` helpers. */
export type Temporal =
  | { shape: 'moment'; at: Instant; zone: Zone }
  | { shape: 'interval'; start: Instant; startZone: Zone; end: Instant; endZone: Zone }
  | {
      shape: 'calendar_period';
      startDate: PlainDate;
      /** The first day NOT included. */
      endDate: PlainDate;
      granularity: 'day' | 'week' | 'month' | 'year';
    };

/** How an item repeats. Build one with the `recurrence` helpers. */
export type Recurrence =
  | { kind: 'rule'; rrule: string; rdates?: string[]; skip?: 'omit' | 'backward' | 'forward' }
  | { kind: 'interval'; every: string; count?: number; until?: Instant };

export type SemanticType = 'event' | 'deadline' | 'task' | 'tracker' | 'log' | 'reminder';
export type Status =
  'planned' | 'in_progress' | 'awaiting_update' | 'completed' | 'cancelled' | 'missed';
export type Availability = 'free' | 'busy' | 'tentative' | 'unavailable';
/** 0 none, 1 low, 2 normal, 3 high, 4 critical. */
export type Priority = 0 | 1 | 2 | 3 | 4;

interface EditableFields {
  description?: string;
  location?: string;
  url?: string;
  semanticType?: SemanticType;
  recurrence?: Recurrence;
  availability?: Availability;
  priority?: Priority;
  status?: Status;
  tags?: string[];
  color?: string;
  /** Written into your extension's own namespace. */
  metadata?: Record<string, unknown>;
  /** `public` lets others with full read access see your metadata. */
  metadataVisibility?: 'private' | 'public';
}

/** What you supply to create an item. */
export interface ItemInput extends EditableFields {
  title: string;
  temporal: Temporal;
  /** Omitted: your extension's own folder. `null`: the top level. */
  directoryId?: string | null;
  /** Your id for this thing, so `upsert` can find it again. */
  externalId?: string;
  /** Ask to be the manager of this item (needs the user's agreement). */
  managed?: boolean;
  /**
   * The person cannot change this item's title, time, description, location, link or repeat
   * rule; only your extension can. They can still delete it, colour it, set reminders, mark it
   * done, or make a copy. Needs `items.lock`.
   */
  locked?: boolean;
}

/** A partial update. `null` clears an optional field. */
export type ItemPatch = {
  [K in keyof EditableFields]?: EditableFields[K] | null;
} & {
  title?: string;
  temporal?: Temporal;
  /** `true` locks the item (needs `items.lock`), `false` hands it back to the person. */
  locked?: boolean;
};

/** One event in a set you hand to `api.provided.set`. */
export interface ProvidedEvent {
  /** Your id for this event. Keep it the same from run to run, for example `diwali-2027`. */
  id: string;
  title: string;
  temporal: Temporal;
  description?: string;
  location?: string;
  url?: string;
  recurrence?: Recurrence;
  semanticType?: SemanticType;
  /** Default `free`. */
  availability?: Availability;
  tags?: string[];
  /** One of the places in your manifest's `contributes.places`: where the person wants it to go. */
  place?: string;
  /** Used when the event first appears. After that the colour is the person's. */
  color?: string;
  /**
   * Ticks or unticks the event in Directories; an unticked one is off the calendar. Leave it out
   * and the box stays however the person left it.
   */
  checked?: boolean;
}

export interface ProvidedResult {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  /** You sent an empty list where there were events, so the previous ones were kept. */
  keptPrevious: boolean;
  /**
   * How many of these events the person has put in the Trash. They stay there: what a person
   * deleted stays deleted, unless you pass `bringBack` after they ask for it. Absent in an older app.
   */
  trashed?: number;
}

export interface BasicItem {
  id: string;
  title: string;
  temporal: Temporal;
  availability: Availability;
  semanticType: SemanticType;
  status: Status;
  priority: Priority;
  directoryId: string | null;
}

export interface FullItem extends BasicItem {
  description?: string;
  location?: string;
  url?: string;
  recurrence?: Recurrence;
  tags: string[];
  color?: string;
  managedBy: string | null;
  /** Present when only the extension that made the item may change its time and details. */
  locked?: true;
  metadata: Record<string, { visibility: 'private' | 'public'; data: Record<string, unknown> }>;
  revision: number;
  createdAt: Instant;
  updatedAt: Instant;
}

/**
 * An item as far as your extension may see it. Check `level` before reading fields: the user
 * decides how much each extension sees.
 */
export type ProjectedItem =
  | { level: 'discover'; id: string }
  | { level: 'availability'; id: string; temporal: Temporal; availability: Availability }
  | ({ level: 'read_basic' } & BasicItem)
  | ({ level: 'read_full' } & FullItem);

export interface QueryOptions {
  window?: { start: Instant; end: Instant };
  directoryIds?: string[];
  includeDescendants?: boolean;
  /** The same search syntax as the app's search box. */
  filter?: string;
  managedOnly?: boolean;
  semanticTypes?: SemanticType[];
  /** At most 500. Default 100. */
  limit?: number;
  cursor?: string;
}

export interface UpsertEntry extends ItemInput {
  externalId: string;
}

export interface UpsertResult {
  created: string[];
  updated: string[];
  unchanged: string[];
  /** Entries that did not apply, by their position in your array. */
  failed: { index: number; error: { code: string; message: string } }[];
}

export interface Directory {
  id: string;
  parentId: string | null;
  name: string;
  color?: string;
  icon?: string;
}

export interface Session {
  provider: string;
  label: string;
  scopes: string[];
  connectedAt: Instant;
}
