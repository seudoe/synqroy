import type { ExtensionAbout } from '@synqroy/protocol';
import type { MarketDetail, MarketListing } from '@synqroy/api-client';
import type {
  Alert,
  Counters,
  Directory,
  ErrorCode,
  FilterSpec,
  Item,
  RecurrenceException,
} from '@synqroy/core';
import type { ExtensionPromptDto, ExtensionUiDto, ExtensionUiEvent } from '@synqroy/host/uiTypes';
import { INSIGHT_KINDS, ShadesSchema } from '@synqroy/core';
import { z } from 'zod';
import type {
  AccessRow,
  AiCapabilities,
  AssistantState,
  Insight,
  ThreadView,
} from './assistant.js';
import type { CaptureState } from '../capture.js';
import type { AccountDevices, AccountState, OtherExtension, SyncProblems } from './account.js';
import type { GcalState } from './gcal.js';
import type { GmailState, GmailSuggestion } from './gmail.js';
import { entity, method, type ClientApi } from './define.js';

const id = z.string().min(1).max(64);
const instant = z.string().min(20).max(40);
const zone = z.string().min(1).max(64);
const bool = z.boolean();
const STD: ErrorCode[] = [
  'ITEM_LOCKED',
  'VALIDATION_FAILED',
  'NOT_FOUND',
  'REVISION_CONFLICT',
  'ACL_DENIED',
  'OP_INVALID',
];
const TREE: ErrorCode[] = [
  ...STD,
  'TREE_NAME_INVALID',
  'TREE_NAME_TAKEN',
  'TREE_CYCLE',
  'TREE_TOO_DEEP',
];

export interface ProfileInfo {
  readonly profileId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly systemZone: string;
  readonly schemaVersion: number;
  readonly appVersion: string;
  readonly platform: string;
  readonly safeMode: boolean;
  readonly recovery: boolean;
}

export interface OpsStatus {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export interface WindowEntryDto {
  readonly item: Item;
  readonly series?: {
    readonly seriesId: string;
    readonly recurrenceId: string;
    readonly isException: boolean;
  };
}

/** The extension behind a locked or provided item. */
export interface ItemProvider {
  readonly extensionId: string;
  readonly name: string;
  readonly publisher: string;
  /** Ours, installed from the store. */
  readonly official: boolean;
  /** Kept on this device only, and gone when the extension is. */
  readonly provided: boolean;
  /** When the extension last delivered its events. Provided items only. */
  readonly updatedAt: string | null;
}

export interface ItemDetail {
  readonly provider: ItemProvider | null;
  readonly item: Item;
  readonly alerts: Alert[];
  readonly exceptions: RecurrenceException[];
  readonly directoryPath: string | null;
}

/** What the explorer needs per item, read from indexed columns (no JSON parse). */
export interface ItemRow {
  readonly id: string;
  readonly title: string;
  readonly directoryId: string | null;
  readonly semanticType: string;
  readonly status: string;
  readonly priority: number;
  readonly startMs: number | null;
  readonly startDate: string | null;
  readonly zone: string | null;
  readonly endMs: number | null;
  /** The day after the last one of an all-day item. */
  readonly endDate: string | null;
  readonly recurring: boolean;
  /** Unchecked in its directory. */
  readonly hidden: boolean;
  /** The extension that made it. */
  readonly extensionId: string | null;
}

export interface SavedView {
  readonly id: string;
  readonly name: string;
  readonly view: 'day' | 'week' | 'nday' | 'month' | 'year' | 'schedule';
  readonly nDays: number;
  readonly directoryIds: string[] | null;
  readonly query: string;
}
export interface VirtualFolder {
  readonly id: string;
  readonly name: string;
  readonly query: string;
}

export interface DevEntryDto {
  seq: number;
  at: number;
  kind: 'call' | 'log' | 'network';
  extensionId: string;
  /** The method, the log level, or `GET https://origin`. */
  method: string;
  outcome: 'ok' | 'denied' | 'error';
  code?: string;
  /** The parameters or the message, shortened. */
  detail: string;
}
export interface DevStateDto {
  entries: DevEntryDto[];
  warnings: string[];
  network: { offline: boolean; delayMs: number; mocks: number };
}
export interface DevPanelDto extends DevStateDto {
  extensions: { id: string; version: string; jobs: string[] }[];
}
const DevRequestSchema = z.object({
  /** Only entries after this one. */
  since: z.number().int().min(0),
  clear: z.boolean().optional(),
  offline: z.boolean().optional(),
  delayMs: z.number().int().min(0).max(30_000).optional(),
  useMocks: z.boolean().optional(),
  /** Mocks given directly, as a test does. */
  mocks: z.array(z.unknown()).max(200).optional(),
  reload: z.string().max(100).optional(),
  inspect: z.string().max(100).optional(),
  runJob: z.object({ id: z.string().max(100), jobId: z.string().max(100) }).optional(),
});
export type DevRequest = z.infer<typeof DevRequestSchema>;

export interface AlertFireDto {
  readonly fireAt: string;
  readonly itemId: string;
  readonly title: string;
  readonly dedupeKey: string;
  readonly persistent: boolean;
  readonly source: string;
  readonly missed: boolean;
}
export interface AlertHistoryDto {
  readonly dedupeKey: string;
  readonly itemId: string | null;
  readonly title: string;
  readonly fireAt: string;
  readonly missed: boolean;
}

export interface SearchHitDto {
  readonly item: Item;
  readonly snippet?: string;
  readonly directoryPath: string | null;
}

export interface ChangeBatchDto {
  readonly aclVersion: number;
  readonly seq: number;
  readonly groupId: string;
  readonly entities: readonly {
    type: string;
    id: string;
    kind: 'created' | 'updated' | 'deleted';
  }[];
}

/** What the Extensions page shows for one installed extension. */
export interface ExtensionInfoDto {
  readonly id: string;
  /** What its manifest says, for the extension's page. */
  readonly about: ExtensionAbout;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly status: 'active' | 'disabled' | 'quarantined' | 'revoked';
  readonly dev: boolean;
  /** Why it cannot run in this app (needs a newer one, or was made for an older one), if so. */
  readonly incompatible: 'newer-app' | 'older-extension' | null;
  readonly runtime: 'running' | 'starting' | 'stopped' | 'crashed' | 'quarantined';
  readonly approved: readonly string[];
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly origins: readonly string[];
  readonly approvedOrigins: readonly string[];
  readonly manageOwnItems: boolean;
  readonly mountDirectoryId: string | null;
  readonly previousVersion: string | null;
  readonly contributes: {
    readonly commands: readonly { id: string; title: string }[];
    readonly statusItems: number;
    readonly views: number;
  };
  readonly stats: {
    readonly memoryMb: number | null;
    readonly inFlight: number;
    readonly crashes: number;
  };
}

export interface ExtensionSettingsDto {
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly values: Readonly<Record<string, unknown>>;
}

/** One place of an extension: where its events go, as Settings shows it. */
export interface ExtensionPlaceDto {
  readonly id: string;
  readonly title: string;
  readonly isDefault: boolean;
  readonly dirId: string | null;
  readonly path: readonly string[];
  readonly count: number;
}

export interface ExtensionPlacesDto {
  readonly id: string;
  readonly name: string;
  readonly places: readonly ExtensionPlaceDto[];
}

export interface PendingInstallDto {
  readonly token: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly source: 'zip' | 'folder';
  readonly dev: boolean;
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly origins: readonly string[];
  readonly disclosures: readonly {
    origin: string;
    purpose: string;
    dataCategories: readonly string[];
  }[];
  readonly installedVersion: string | null;
  /** For an update: what it asks beyond the earlier approval. */
  readonly escalation: {
    readonly capabilities: readonly string[];
    readonly origins: readonly string[];
  } | null;
  readonly warnings: readonly string[];
}

export interface StoreStatusDto {
  readonly signedIn: boolean;
  readonly checkedAt: number | null;
  /** Updates that ask for more than was agreed. */
  readonly waiting: readonly { id: string; version: string }[];
  readonly revoked: readonly { id: string; reason: string }[];
}

export const contract = {
  /** Internal: main → data service only. Never exposed to the renderer (see INTERNAL_DOMAINS). */
  xhost: {
    capture: method({
      params: z.object({ op: z.string(), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    ai: method({
      params: z.object({ op: z.string(), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    call: method({
      params: z.object({ extensionId: id, method: z.string().max(64), params: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    sync: method({
      params: z.object({ op: z.string().max(40), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    gcal: method({
      params: z.object({ op: z.string().max(40), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    gmail: method({
      params: z.object({ op: z.string().max(40), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
    admin: method({
      params: z.object({ op: z.string().max(40), args: z.unknown() }),
      result: z.unknown(),
      errors: [],
    }),
  },
  extensions: {
    list: method({ params: z.object({}), result: entity<ExtensionInfoDto[]>(), errors: [] }),
    dev: method({
      params: DevRequestSchema,
      result: z.object({ panel: entity<DevPanelDto>().nullable() }),
      errors: ['VALIDATION_FAILED'],
    }),
    pickPackage: method({
      params: z.object({ kind: z.enum(['zip', 'folder', 'startup']) }),
      result: z.object({ pending: entity<PendingInstallDto>().nullable() }),
      errors: ['VALIDATION_FAILED'],
    }),
    install: method({
      params: z.object({
        token: z.string().min(8).max(80),
        capabilities: z.array(z.string().max(40)).max(40),
        origins: z.array(z.string().max(200)).max(20),
        manageOwnItems: z.boolean(),
      }),
      result: entity<ExtensionInfoDto>(),
      errors: ['VALIDATION_FAILED', 'NOT_FOUND'],
    }),
    cancelPending: method({
      params: z.object({ token: z.string().min(8).max(80) }),
      result: z.object({}),
      errors: [],
    }),
    setEnabled: method({
      params: z.object({ id, enabled: z.boolean() }),
      result: z.object({}),
      errors: ['NOT_FOUND'],
    }),
    setApproval: method({
      params: z.object({
        id,
        capabilities: z.array(z.string().max(40)).max(40),
        origins: z.array(z.string().max(200)).max(20),
        manageOwnItems: z.boolean(),
      }),
      result: z.object({}),
      errors: ['NOT_FOUND', 'VALIDATION_FAILED'],
    }),
    uninstall: method({
      params: z.object({ id, deleteItems: z.boolean() }),
      result: z.object({ removedItems: z.number() }),
      errors: ['NOT_FOUND'],
    }),
    rollback: method({
      params: z.object({ id }),
      result: z.object({ version: z.string() }),
      errors: ['NOT_FOUND', 'VALIDATION_FAILED'],
    }),
    docs: method({
      params: z.object({ id }),
      result: z.object({ readme: z.string(), changelog: z.string() }),
      errors: [],
    }),
    ui: method({ params: z.object({}), result: entity<ExtensionUiDto>(), errors: [] }),
    answer: method({
      params: z.object({ promptId: z.string().max(20), value: z.string().max(500).nullable() }),
      result: z.object({ accepted: z.boolean() }),
      errors: [],
    }),
    settings: method({
      params: z.object({ id }),
      result: entity<ExtensionSettingsDto>(),
      errors: ['NOT_FOUND'],
    }),
    /** Every installed extension that lists places, with where each place goes now. */
    places: method({ params: z.object({}), result: entity<ExtensionPlacesDto[]>(), errors: [] }),
    /** Sends a place to a folder (`dirId`), the top level (`null`) or its default (`'default'`). */
    setPlace: method({
      params: z.object({
        id,
        place: z.string().min(1).max(40),
        dirId: z.union([z.string().max(100), z.null()]),
        move: z.boolean(),
        onlyOwn: z.boolean(),
      }),
      result: z.object({ moved: z.number() }),
      errors: ['NOT_FOUND', 'VALIDATION_FAILED'],
    }),
    setSetting: method({
      params: z.object({ id, key: z.string().min(1).max(100), value: z.unknown() }),
      result: z.object({}),
      errors: ['NOT_FOUND', 'VALIDATION_FAILED'],
    }),
    /** The icon of a view as a data address, or null when it has none or it is not a plain svg. */
    viewIcon: method({
      params: z.object({ id, path: z.string().min(1).max(200) }),
      result: z.object({ dataUrl: z.string().nullable() }),
      errors: [],
    }),
    /** An extension's logo as a data address, or null when it has none that is safe to show. */
    icon: method({
      params: z.object({ id }),
      result: z.object({ name: z.string().nullable(), dataUrl: z.string().nullable() }),
      errors: [],
    }),
    openView: method({
      params: z.object({ id, viewId: z.string().max(100) }),
      result: z.object({ opened: z.boolean() }),
      errors: [],
    }),
    closeView: method({
      params: z.object({ id, viewId: z.string().max(100) }),
      result: z.object({}),
      errors: [],
    }),
    viewRequest: method({
      params: z.object({ id, viewId: z.string().max(100), message: z.unknown() }),
      result: z.object({ reply: z.unknown() }),
      errors: ['VALIDATION_FAILED'],
    }),
    runCommand: method({
      params: z.object({
        id,
        command: z.string().max(100),
        args: z.array(z.string().max(64)).max(2).optional(),
      }),
      result: z.object({ ran: z.boolean() }),
      errors: [],
    }),
    audit: method({
      params: z.object({ id }),
      result: entity<{ entries: unknown[] }>(),
      errors: [],
    }),
    storeSearch: method({
      params: z.object({
        q: z.string().max(100),
        category: z.string().max(30),
        sort: z.enum(['relevance', 'installs', 'rating', 'newest']),
      }),
      result: entity<{ extensions: MarketListing[]; categories: string[] }>(),
      errors: ['VALIDATION_FAILED'],
    }),
    storeDetail: method({
      params: z.object({ id }),
      result: entity<MarketDetail>(),
      errors: ['VALIDATION_FAILED', 'NOT_FOUND'],
    }),
    storeInstall: method({
      params: z.object({ id }),
      result: z.object({ pending: entity<PendingInstallDto>() }),
      errors: ['VALIDATION_FAILED', 'NOT_FOUND'],
    }),
    storeReview: method({
      params: z.object({
        id,
        stars: z.number().int().min(1).max(5),
        text: z.string().max(1000),
      }),
      result: z.object({}),
      errors: ['VALIDATION_FAILED'],
    }),
    storeRemoveReview: method({
      params: z.object({ id }),
      result: z.object({}),
      errors: ['VALIDATION_FAILED'],
    }),
    storeStatus: method({
      params: z.object({ check: z.boolean().optional() }),
      result: entity<StoreStatusDto>(),
      errors: ['VALIDATION_FAILED'],
    }),
  },
  profile: {
    get: method({ params: z.object({}), result: entity<ProfileInfo>(), errors: [] }),
  },
  directories: {
    list: method({
      params: z.object({ includeDeleted: bool.optional() }),
      result: entity<Directory[]>(),
      errors: [],
    }),
    create: method({
      params: z.object({
        parentId: id.nullable(),
        name: z.string().max(200),
        color: z.string().optional(),
        icon: z.string().optional(),
      }),
      result: entity<Directory>(),
      errors: TREE,
    }),
    rename: method({
      params: z.object({ id, name: z.string().max(200) }),
      result: entity<Directory>(),
      errors: TREE,
    }),
    move: method({
      params: z.object({ id, parentId: id.nullable(), expectedExposure: bool.optional() }),
      result: entity<Directory>(),
      errors: TREE,
    }),
    patch: method({
      params: z.object({
        id,
        hidden: bool.optional(),
        color: z.string().nullable().optional(),
        shades: ShadesSchema.nullable().optional(),
        icon: z.string().nullable().optional(),
      }),
      result: entity<Directory>(),
      errors: STD,
    }),
    delete: method({
      params: z.object({ id }),
      result: z.object({ items: z.number(), directories: z.number() }),
      errors: STD,
    }),
    restore: method({
      params: z.object({ id }),
      result: z.object({ items: z.number(), directories: z.number() }),
      errors: TREE,
    }),
  },
  items: {
    window: method({
      params: z.object({
        start: instant,
        end: instant,
        viewerZone: zone,
        directoryIds: z.array(id).nullable(),
        exactDirectories: bool.optional(),
        query: z.string().max(500).optional(),
        weekStart: z.number().int().min(1).max(7).optional(),
      }),
      result: z.object({ entries: entity<WindowEntryDto[]>(), truncated: bool }),
      errors: [],
    }),
    get: method({ params: z.object({ id }), result: entity<ItemDetail>(), errors: ['NOT_FOUND'] }),
    create: method({
      params: z.object({ draft: entity<Record<string, unknown>>() }),
      result: entity<Item>(),
      errors: STD,
    }),
    update: method({
      params: z.object({
        id,
        changes: entity<Record<string, unknown>>(),
        removeFields: z.array(z.string()).optional(),
        expectedRevision: z.number().int().optional(),
      }),
      result: entity<Item>(),
      errors: STD,
    }),
    /**
     * Makes personal, editable copies and unchecks the originals, as one undoable step.
     * Give the items, or an extension to copy all of its locked and provided events.
     */
    copy: method({
      params: z.union([
        z.object({ ids: z.array(id).min(1).max(5000) }).strict(),
        z.object({ extensionId: z.string().min(1).max(256) }).strict(),
      ]),
      result: z.object({ ids: z.array(z.string()) }),
      errors: STD,
    }),
    /** Unchecks items (off the calendar, no reminders) or checks them again. */
    setHidden: method({
      params: z.object({ ids: z.array(id).min(1).max(5000), hidden: bool }),
      result: z.object({ changed: z.number() }),
      errors: STD,
    }),
    move: method({
      params: z.object({ ids: z.array(id).min(1).max(5000), directoryId: id.nullable() }),
      result: z.object({ moved: z.number() }),
      errors: STD,
    }),
    delete: method({
      params: z.object({ ids: z.array(id).min(1).max(5000) }),
      result: z.object({ deleted: z.number() }),
      errors: STD,
    }),
    setAlerts: method({
      params: z.object({ id, alerts: entity<Alert[]>() }),
      result: z.object({ alerts: z.number() }),
      errors: STD,
    }),
    editOccurrence: method({
      params: z.object({
        seriesId: id,
        recurrenceId: z.string(),
        /** Fields to override on this occurrence only; an empty object clears the override. */
        changes: entity<Record<string, unknown>>(),
      }),
      result: z.object({ ok: z.literal(true) }),
      errors: STD,
    }),
    cancelOccurrence: method({
      params: z.object({ seriesId: id, recurrenceId: z.string(), cancelled: bool }),
      result: z.object({ ok: z.literal(true) }),
      errors: STD,
    }),
    restore: method({
      params: z.object({ ids: z.array(id).min(1).max(5000) }),
      result: z.object({ restored: z.number() }),
      errors: STD,
    }),
    counters: method({
      params: z.object({
        directoryIds: z.array(id).nullable(),
        exactDirectories: bool.optional(),
        zone,
      }),
      result: entity<Counters>(),
      errors: [],
    }),
    rows: method({ params: z.object({}), result: entity<ItemRow[]>(), errors: [] }),
    recent: method({
      params: z.object({ limit: z.number().int().min(1).max(200) }),
      result: entity<Item[]>(),
      errors: [],
    }),
  },
  ops: {
    undo: method({
      params: z.object({ force: bool.optional() }),
      result: z.object({ summary: z.string() }),
      errors: ['NOT_FOUND', 'UNDO_CONFLICT', ...STD],
    }),
    redo: method({
      params: z.object({ force: bool.optional() }),
      result: z.object({ summary: z.string() }),
      errors: ['NOT_FOUND', 'UNDO_CONFLICT', ...STD],
    }),
    status: method({ params: z.object({}), result: entity<OpsStatus>(), errors: [] }),
  },
  search: {
    query: method({
      params: z.object({
        text: z.string().max(500),
        limit: z.number().int().min(1).max(500),
        zone,
      }),
      result: entity<SearchHitDto[]>(),
      errors: [],
    }),
    filterSpec: method({
      params: z.object({ text: z.string().max(500), zone }),
      result: entity<FilterSpec | null>(),
      errors: [],
    }),
  },
  settings: {
    getAll: method({ params: z.object({}), result: z.record(z.string(), z.unknown()), errors: [] }),
    set: method({
      params: z.object({ key: z.string().min(1).max(120), value: z.unknown() }),
      result: z.object({}),
      errors: [],
    }),
  },
  views: {
    list: method({ params: z.object({}), result: entity<SavedView[]>(), errors: [] }),
    save: method({ params: entity<SavedView>(), result: z.object({}), errors: [] }),
    remove: method({ params: z.object({ id }), result: z.object({}), errors: [] }),
  },
  folders: {
    list: method({ params: z.object({}), result: entity<VirtualFolder[]>(), errors: [] }),
    save: method({ params: entity<VirtualFolder>(), result: z.object({}), errors: [] }),
    remove: method({ params: z.object({ id }), result: z.object({}), errors: [] }),
  },
  alerts: {
    upcoming: method({
      params: z.object({
        horizonHours: z.number().min(1).max(168),
        lookbackMinutes: z.number().min(0).max(10080),
        zone: z.string().min(1).max(64),
      }),
      result: entity<AlertFireDto[]>(),
      errors: STD,
    }),
    markFired: method({
      params: z.object({
        entries: z
          .array(
            z.object({
              dedupeKey: z.string().max(64),
              itemId: id,
              title: z.string().max(500),
              fireAt: z.string().max(40),
              missed: z.boolean(),
            }),
          )
          .max(500),
      }),
      result: z.object({ fresh: z.array(z.string()) }),
      errors: STD,
    }),
    history: method({
      params: z.object({ days: z.number().int().min(1).max(30) }),
      result: entity<AlertHistoryDto[]>(),
      errors: STD,
    }),
    snooze: method({
      params: z.object({ itemId: id, minutes: z.number().int().min(1).max(10080) }),
      result: z.object({ at: z.string() }),
      errors: STD,
    }),
  },
  exchange: {
    export: method({
      params: z.object({
        format: z.enum(['json', 'ics']),
        directoryIds: z.array(id).max(5000).nullable(),
      }),
      result: z.object({ filename: z.string(), content: z.string(), count: z.number() }),
      errors: STD,
    }),
    import: method({
      params: z.object({ content: z.string().max(50_000_000) }),
      result: z.object({ directories: z.number(), items: z.number(), skipped: z.number() }),
      errors: STD,
    }),
  },
  trash: {
    list: method({
      params: z.object({}),
      result: entity<{ directories: Directory[]; items: Item[] }>(),
      errors: [],
    }),
    purge: method({
      params: z.object({ olderThanDays: z.number().int().min(0).optional() }),
      result: z.object({ purged: z.number() }),
      errors: [],
    }),
  },
  capture: {
    start: method({
      params: z.object({
        source: z.enum(['screen', 'clipboard', 'file', 'text']),
        text: z.string().max(40_000).optional(),
      }),
      result: z.object({}),
      errors: [],
    }),
    state: method({ params: z.object({}), result: entity<CaptureState>(), errors: [] }),
    settings: method({
      params: z.object({
        patch: z.object({
          shortcut: z.string().min(1).max(60).optional(),
          defaultDirectoryId: id.nullable().optional(),
          cardCorner: z.enum(['bottom-right', 'top-right']).optional(),
        }),
      }),
      result: entity<CaptureState>(),
      errors: [],
    }),
    manage: method({
      params: z.object({
        action: z.enum(['clearHistory', 'discard', 'processQueue']),
        id: z.string().max(100).optional(),
      }),
      result: entity<CaptureState>(),
      errors: [],
    }),
  },
  assistant: {
    state: method({ params: z.object({}), result: entity<AssistantState>(), errors: [] }),
    thread: method({
      params: z.object({ id }),
      result: entity<ThreadView>(),
      errors: ['NOT_FOUND'],
    }),
    send: method({
      params: z.object({
        threadId: id.nullable(),
        text: z.string().trim().min(1).max(4000),
        context: z.object({ itemId: id, label: z.string().max(200) }).optional(),
      }),
      result: z.object({ threadId: z.string() }),
      errors: ['VALIDATION_FAILED', 'NOT_FOUND'],
    }),
    stop: method({ params: z.object({}), result: z.object({}), errors: [] }),
    decide: method({
      params: z.object({
        threadId: id,
        proposalId: id,
        action: z.enum(['apply', 'discard', 'undo']),
        confirmed: bool.optional(),
      }),
      result: z.object({}),
      errors: ['NOT_FOUND', 'VALIDATION_FAILED'],
    }),
    transcribe: method({
      params: z.object({
        audio: z.string().min(1).max(3_000_000),
        mime: z.enum(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav']),
        live: bool.optional(),
      }),
      result: z.object({ text: z.string() }),
      errors: ['VALIDATION_FAILED'],
    }),
    speechStatus: method({
      params: z.object({ prepare: bool }),
      result: z.object({
        state: z.enum(['ready', 'missing', 'downloading', 'unsupported', 'failed']),
        percent: z.number().optional(),
      }),
      errors: [],
    }),
    speechOpen: method({
      params: z.object({}),
      result: z.object({ id: z.string().nullable() }),
      errors: [],
    }),
    speechFeed: method({
      params: z.object({ id: z.string().min(1).max(100), pcm: z.string().min(1).max(2_000_000) }),
      result: z.object({ text: z.string() }),
      errors: [],
    }),
    speechClose: method({
      params: z.object({ id: z.string().min(1).max(100), keep: bool }),
      result: z.object({ text: z.string() }),
      errors: [],
    }),
    manage: method({
      params: z.object({
        action: z.enum(['delete', 'rename', 'pin', 'unpin', 'clear', 'sync']),
        id: id.optional(),
        title: z.string().max(200).optional(),
      }),
      result: z.object({}),
      errors: ['NOT_FOUND'],
    }),
    settings: method({
      params: z.object({
        patch: z
          .object({
            strictness: z.enum(['standard', 'always']),
            briefing: z.object({
              enabled: bool,
              time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
            }),
            insightsOff: z.array(z.enum(INSIGHT_KINDS)),
            notifyInsights: bool,
            acceptNotice: bool,
          })
          .partial(),
      }),
      result: z.object({}),
      errors: [],
    }),
    access: method({
      params: z.object({
        directoryId: id.optional(),
        level: z.enum(['inherit', 'full', 'read', 'busy', 'none']).optional(),
        capabilities: z.object({ create: bool, update: bool, delete: bool, move: bool }).optional(),
      }),
      result: entity<{ folders: AccessRow[]; capabilities: AiCapabilities }>(),
      errors: [],
    }),
    insights: method({
      params: z.object({
        dismiss: z.object({ id: z.string().max(400), stamp: z.string().max(20_000) }).optional(),
      }),
      result: entity<Insight[]>(),
      errors: [],
    }),
  },
  account: {
    state: method({ params: z.object({}), result: entity<AccountState>(), errors: [] }),
    signIn: method({
      params: z.object({ server: z.string().min(1).max(200) }),
      result: z.object({}),
      errors: ['VALIDATION_FAILED'],
    }),
    cancelSignIn: method({ params: z.object({}), result: z.object({}), errors: [] }),
    choose: method({
      params: z.object({ mode: z.enum(['merge', 'replace', 'overwrite', 'later']) }),
      result: z.object({}),
      errors: [],
    }),
    device: method({
      params: z.object({
        op: z.enum(['useLocal', 'adoptGate', 'removeRemote', 'remoteToLocal', 'localToGate']),
      }),
      result: z.object({}),
      errors: [],
    }),
    signOut: method({ params: z.object({}), result: z.object({}), errors: [] }),
    syncNow: method({ params: z.object({}), result: z.object({}), errors: [] }),
    issues: method({ params: z.object({}), result: entity<SyncProblems>(), errors: [] }),
    dismiss: method({ params: z.object({ id }), result: z.object({}), errors: [] }),
    dismissAll: method({ params: z.object({}), result: z.object({}), errors: [] }),
    devices: method({ params: z.object({}), result: entity<AccountDevices>(), errors: [] }),
    extensions: method({
      params: z.object({}),
      result: entity<OtherExtension[]>(),
      errors: [],
    }),
    removeDevice: method({
      params: z.object({ id, wipe: z.boolean() }),
      result: z.object({}),
      errors: [],
    }),
    /** The tab arrangement saved on the account (prompt 15 §8). */
    layoutGet: method({
      params: z.object({}),
      result: z.object({ signedIn: z.boolean(), rev: z.number(), layout: z.unknown() }),
      errors: [],
    }),
    layoutPut: method({
      params: z.object({ layout: z.unknown() }),
      result: z.object({ rev: z.number() }),
      errors: ['VALIDATION_FAILED'],
    }),
    exportData: method({
      params: z.object({}),
      result: z.object({ saved: z.boolean() }),
      errors: [],
    }),
    deleteAccount: method({
      params: z.object({ confirmEmail: z.string().max(200) }),
      result: z.object({}),
      errors: [],
    }),
  },
  shell: {
    saveTextFile: method({
      params: z.object({
        defaultName: z.string().max(200),
        content: z.string().max(50_000_000),
      }),
      result: z.object({ saved: z.boolean() }),
      errors: [],
    }),
    openTextFile: method({
      params: z.object({ extensions: z.array(z.string().max(10)).max(5) }),
      result: z.object({ content: z.string().nullable() }),
      errors: ['VALIDATION_FAILED'],
    }),
    openExternal: method({
      params: z.object({ url: z.string().max(2048) }),
      result: z.object({}),
      errors: ['VALIDATION_FAILED'],
    }),
  },
  window: {
    setTheme: method({
      params: z.object({
        background: z.string().max(32),
        foreground: z.string().max(32),
        dark: z.boolean(),
      }),
      result: z.object({}),
      errors: [],
    }),
  },
  gcal: {
    state: method({ params: z.object({}), result: entity<GcalState>(), errors: [] }),
    connect: method({ params: z.object({}), result: entity<GcalState>(), errors: [] }),
    cancelConnect: method({ params: z.object({}), result: z.object({}), errors: [] }),
    disconnect: method({ params: z.object({}), result: entity<GcalState>(), errors: [] }),
    configure: method({
      params: z.object({
        patch: z
          .object({
            enabled: z.boolean(),
            calendarId: z.string().min(1).max(300),
            mode: z.enum(['all', 'only']),
            folders: z.array(z.string().max(100)).max(2000),
          })
          .partial()
          .strict(),
      }),
      result: entity<GcalState>(),
      errors: ['VALIDATION_FAILED'],
    }),
    syncNow: method({ params: z.object({}), result: entity<GcalState>(), errors: [] }),
    duplicates: method({
      params: z.object({}),
      result: z.object({ count: z.number() }),
      errors: [],
    }),
    removeDuplicates: method({
      params: z.object({}),
      result: z.object({ removed: z.number() }),
      errors: [],
    }),
  },
  gmail: {
    state: method({ params: z.object({}), result: entity<GmailState>(), errors: [] }),
    connect: method({ params: z.object({}), result: entity<GmailState>(), errors: [] }),
    cancelConnect: method({ params: z.object({}), result: z.object({}), errors: [] }),
    disconnect: method({ params: z.object({}), result: entity<GmailState>(), errors: [] }),
    configure: method({
      params: z.object({
        patch: z
          .object({
            enabled: z.boolean(),
            categories: z
              .object({
                primary: z.boolean(),
                updates: z.boolean(),
                forums: z.boolean(),
                social: z.boolean(),
                promotions: z.boolean(),
              })
              .partial()
              .strict(),
            read: z
              .object({ invites: z.boolean(), bookings: z.boolean(), ai: z.boolean() })
              .partial()
              .strict(),
            approval: z.enum(['ai', 'all', 'none']),
            blocked: z.array(z.string().max(200)).max(500),
            backDays: z.union([z.literal(0), z.literal(7), z.literal(30)]),
          })
          .partial()
          .strict(),
      }),
      result: entity<GmailState>(),
      errors: ['VALIDATION_FAILED'],
    }),
    syncNow: method({ params: z.object({}), result: entity<GmailState>(), errors: [] }),
    suggestions: method({
      params: z.object({}),
      result: entity<GmailSuggestion[]>(),
      errors: [],
    }),
    accept: method({
      params: z.object({ keys: z.array(z.string().max(300)).max(500).optional() }),
      result: entity<GmailState>(),
      errors: [],
    }),
    dismiss: method({
      params: z.object({ keys: z.array(z.string().max(300)).max(500).optional() }),
      result: entity<GmailState>(),
      errors: [],
    }),
  },
  backups: {
    list: method({
      params: z.object({}),
      result: entity<{ name: string; bytes: number; at: string }[]>(),
      errors: [],
    }),
    create: method({ params: z.object({}), result: z.object({ name: z.string() }), errors: [] }),
  },
} as const;

export type AppContract = typeof contract;
export type SynqroyApi = ClientApi<Omit<AppContract, 'xhost'>>;

export type { ExtensionPromptDto, ExtensionUiDto, ExtensionUiEvent };
