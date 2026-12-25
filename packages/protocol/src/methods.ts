/**
 * The method catalogue (prompt 06 §3.3). Each entry says what it needs, how it is rate limited
 * and when it appeared. The host looks entries up by name; unknown names are `METHOD_NOT_FOUND`.
 */
import { z } from 'zod';
import type { Capability } from './capabilities.js';
import {
  ItemInputSchema,
  ItemPatchSchema,
  ProvidedEventSchema,
  ProvidedResultSchema,
  QueryOptionsSchema,
} from './dto.js';

export type RateClass = 'read' | 'write' | 'notify' | 'status' | 'network' | 'other';

export interface MethodDef {
  readonly params: z.ZodType;
  /** Result shape, for documentation and the SDK; the host builds results itself. */
  readonly result: z.ZodType;
  /**
   * Capabilities, ANY of which allows the call (reads work at whatever level was granted and the
   * result is projected). Empty = no capability needed.
   */
  readonly requires: readonly Capability[];
  readonly rate: RateClass;
  readonly since: string;
  /** Proposed API (decision J6): development installs that list it only. */
  readonly proposal?: string;
  /** Callable from an extension view (iframe) as well as the worker. */
  readonly view: boolean;
}

const READ: readonly Capability[] = [
  'items.discover',
  'items.availability',
  'items.read.basic',
  'items.read.full',
];

const id = z.string().min(1).max(64);
const ids = z.array(id).min(1).max(500);
const none = z.object({}).strict();
const any = z.unknown();
const key = z.string().min(1).max(256);
const json = z.unknown();

function def(
  params: z.ZodType,
  requires: readonly Capability[],
  rate: RateClass,
  opts: { result?: z.ZodType; view?: boolean; proposal?: string } = {},
): MethodDef {
  return {
    params,
    result: opts.result ?? any,
    requires,
    rate,
    since: '1.0.0',
    view: opts.view ?? false,
    ...(opts.proposal === undefined ? {} : { proposal: opts.proposal }),
  };
}

const storageMethods = (ns: 'local' | 'synced'): Record<string, MethodDef> => ({
  [`storage.${ns}.get`]: def(z.object({ key }).strict(), ['storage'], 'read', { view: true }),
  [`storage.${ns}.set`]: def(z.object({ key, value: json }).strict(), ['storage'], 'write', {
    view: true,
  }),
  [`storage.${ns}.delete`]: def(z.object({ key }).strict(), ['storage'], 'write', { view: true }),
  [`storage.${ns}.keys`]: def(none, ['storage'], 'read', { view: true }),
  [`storage.${ns}.entries`]: {
    ...def(z.object({ prefix: z.string().max(256).optional() }).strict(), ['storage'], 'read', {
      view: true,
    }),
    since: '1.2.0',
  },
  [`storage.${ns}.clear`]: def(none, ['storage'], 'write'),
});

export const METHODS = {
  // items
  'items.get': def(z.object({ id }).strict(), READ, 'read', { view: true }),
  'items.query': def(QueryOptionsSchema, READ, 'read', { view: true }),
  'items.create': def(ItemInputSchema, ['items.create'], 'write'),
  'items.update': def(
    z
      .object({ id, patch: ItemPatchSchema, expectedRevision: z.number().int().min(0).optional() })
      .strict(),
    ['items.update'],
    'write',
  ),
  'items.upsert': def(
    z.object({ externalId: z.string().min(1).max(1024), item: ItemInputSchema }).strict(),
    ['items.create', 'items.update'],
    'write',
  ),
  'items.upsertMany': def(
    z
      .object({
        items: z
          .array(
            z.object({ externalId: z.string().min(1).max(1024), item: ItemInputSchema }).strict(),
          )
          .min(1)
          .max(2000),
        atomic: z.boolean().optional(),
      })
      .strict(),
    ['items.create', 'items.update'],
    'write',
  ),
  'items.delete': def(z.object({ ids }).strict(), ['items.delete'], 'write'),
  'items.restore': def(z.object({ ids }).strict(), ['items.delete'], 'write'),
  'items.move': def(
    z.object({ ids, directoryId: id.nullable() }).strict(),
    ['items.move'],
    'write',
  ),
  'items.changesSince': def(z.object({ cursor: z.number().int().min(0) }).strict(), READ, 'read'),
  'provided.set': def(
    z
      .object({
        collection: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-z0-9][a-z0-9._-]*$/),
        events: z.array(ProvidedEventSchema).max(2000),
        allowEmpty: z.boolean().optional(),
        /** A folder inside the extension's own, for this collection's events. */
        folder: z.string().trim().min(1).max(80).optional(),
        /** `'auto'`: a folder made now gets a colour far from the ones already in the calendar. */
        folderColor: z.literal('auto').optional(),
        /** The place (from the manifest) every event of this call goes to, unless it names its own. */
        place: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,39}$/)
          .optional(),
        /** Events the person put in the Trash come back (into their folder), on their request. */
        bringBack: z.boolean().optional(),
      })
      .strict(),
    ['items.provide'],
    'write',
    { result: ProvidedResultSchema },
  ),
  // occurrences + recurrence
  'occurrences.query': def(
    z
      .object({
        start: z.string().max(40),
        end: z.string().max(40),
        directoryIds: z.array(id).max(200).optional(),
        limit: z.number().int().min(1).max(2000).optional(),
      })
      .strict(),
    READ,
    'read',
    { view: true },
  ),
  'recurrence.skipOccurrence': def(
    z.object({ seriesId: id, recurrenceId: z.string().max(40) }).strict(),
    ['items.update'],
    'write',
  ),
  'recurrence.overrideOccurrence': def(
    z.object({ seriesId: id, recurrenceId: z.string().max(40), changes: ItemPatchSchema }).strict(),
    ['items.update'],
    'write',
  ),
  // directories
  'directories.list': def(none, READ, 'read', { view: true }),
  'directories.get': def(z.object({ id }).strict(), READ, 'read', { view: true }),
  'directories.create': def(
    z.object({ parentId: id.nullable().optional(), name: z.string().min(1).max(80) }).strict(),
    ['directories.manage'],
    'write',
  ),
  'directories.rename': def(
    z.object({ id, name: z.string().min(1).max(80) }).strict(),
    ['directories.manage'],
    'write',
  ),
  'directories.move': def(
    z.object({ id, parentId: id.nullable() }).strict(),
    ['directories.manage'],
    'write',
  ),
  // availability
  'availability.query': def(
    z.object({ start: z.string().max(40), end: z.string().max(40) }).strict(),
    ['items.availability'],
    'read',
    { view: true },
  ),
  'availability.findFreeSlots': def(
    z
      .object({
        start: z.string().max(40),
        end: z.string().max(40),
        minutes: z.number().int().min(5).max(1440),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    ['items.availability'],
    'read',
  ),
  // alerts
  'alerts.list': def(z.object({ itemId: id }).strict(), ['alerts.manage'], 'read'),
  'alerts.set': def(
    z.object({ itemId: id, alerts: z.array(z.record(z.string(), z.unknown())).max(20) }).strict(),
    ['alerts.manage'],
    'write',
  ),
  // notifications
  'notifications.show': def(
    z
      .object({
        title: z.string().min(1).max(100),
        body: z.string().max(300).optional(),
        itemId: id.optional(),
      })
      .strict(),
    ['notifications.show'],
    'notify',
  ),
  'notifications.schedule': def(
    z
      .object({
        key,
        at: z.string().max(40),
        title: z.string().min(1).max(100),
        body: z.string().max(300).optional(),
      })
      .strict(),
    ['notifications.show'],
    'notify',
  ),
  'notifications.cancel': def(z.object({ key }).strict(), ['notifications.show'], 'write'),
  'notifications.list': def(none, ['notifications.show'], 'read'),
  // storage / secrets
  ...storageMethods('local'),
  ...storageMethods('synced'),
  'secrets.get': def(z.object({ key }).strict(), ['secrets'], 'read'),
  'secrets.set': def(
    z.object({ key, value: z.string().max(16384) }).strict(),
    ['secrets'],
    'write',
  ),
  'secrets.delete': def(z.object({ key }).strict(), ['secrets'], 'write'),
  // network + auth
  'network.fetch': def(
    z
      .object({
        url: z.string().min(8).max(4096),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
        headers: z.record(z.string().max(100), z.string().max(4096)).optional(),
        body: z
          .string()
          .max(1024 * 1024)
          .optional(),
        /** `base64`: the body is bytes. */
        bodyEncoding: z.literal('base64').optional(),
        auth: z.string().max(64).optional(),
        timeoutMs: z.number().int().min(100).max(30_000).optional(),
      })
      .strict(),
    ['network'],
    'network',
  ),
  'auth.connect': def(
    z.object({ provider: id, scopes: z.array(z.string().max(100)).max(30).optional() }).strict(),
    ['auth.oauth'],
    'other',
  ),
  'auth.getSession': def(z.object({ provider: id }).strict(), ['auth.oauth'], 'read'),
  'auth.listSessions': def(none, ['auth.oauth'], 'read'),
  'auth.disconnect': def(z.object({ provider: id }).strict(), ['auth.oauth'], 'write'),
  // commands / views / status / window
  'commands.register': def(
    z.object({ id: z.string().min(1).max(128) }).strict(),
    ['commands'],
    'write',
  ),
  'commands.execute': def(
    z.object({ id: z.string().min(1).max(128), args: z.array(json).max(10).optional() }).strict(),
    ['commands'],
    'write',
    { view: true },
  ),
  'views.postMessage': def(
    z.object({ viewId: id, message: json }).strict(),
    ['views.main', 'views.sidebar'],
    'write',
    { view: true },
  ),
  'views.setBadge': def(
    z.object({ viewId: id, count: z.number().int().min(0).max(9999).nullable() }).strict(),
    ['views.main', 'views.sidebar'],
    'status',
    { view: true },
  ),
  'views.setTitle': def(
    z.object({ viewId: id, title: z.string().min(1).max(80) }).strict(),
    ['views.main', 'views.sidebar'],
    'status',
    { view: true },
  ),
  'views.reveal': def(z.object({ viewId: id }).strict(), ['views.main', 'views.sidebar'], 'write'),
  'statusBar.update': def(
    z
      .object({
        id,
        text: z.string().max(40).optional(),
        tooltip: z.string().max(200).optional(),
        icon: z.string().max(32).optional(),
      })
      .strict(),
    [],
    'status',
  ),
  'statusBar.hide': def(z.object({ id }).strict(), [], 'status'),
  'window.progress': def(
    z
      .object({
        progressId: id,
        title: z.string().min(1).max(60),
        message: z.string().max(100).optional(),
        percent: z.number().min(0).max(100).optional(),
        done: z.boolean().optional(),
      })
      .strict(),
    [],
    'status',
  ),
  'window.showMessage': def(
    z
      .object({ level: z.enum(['info', 'warning', 'error']), message: z.string().min(1).max(500) })
      .strict(),
    [],
    'notify',
    { view: true },
  ),
  // Opens the system browser. The host checks the address against the origins the manifest declares.
  'window.openExternal': def(
    z.object({ url: z.string().min(1).max(2048) }).strict(),
    ['network'],
    'notify',
  ),
  'window.showQuickPick': def(
    z
      .object({
        items: z
          .array(
            z
              .object({
                label: z.string().max(100),
                description: z.string().max(200).optional(),
                id: z.string().max(64),
              })
              .strict(),
          )
          .min(1)
          .max(200),
        title: z.string().max(100).optional(),
      })
      .strict(),
    [],
    'other',
    { view: true },
  ),
  'window.showInputBox': def(
    z
      .object({
        prompt: z.string().max(200),
        value: z.string().max(500).optional(),
        password: z.boolean().optional(),
      })
      .strict(),
    [],
    'other',
    { view: true },
  ),
  // settings / permissions / scheduler
  'settings.get': def(z.object({ key }).strict(), [], 'read', { view: true }),
  'settings.getAll': def(none, [], 'read', { view: true }),
  'settings.update': def(z.object({ key, value: json }).strict(), [], 'write', { view: true }),
  'permissions.check': def(z.object({ capability: z.string().max(40) }).strict(), [], 'read', {
    view: true,
  }),
  'permissions.request': def(
    z.object({ capability: z.string().max(40), reason: z.string().max(200).optional() }).strict(),
    [],
    'other',
    { view: true },
  ),
  'scheduler.register': def(
    z
      .object({
        id,
        every: z.string().max(20),
        requires: z.enum(['network', 'none']).optional(),
        runOn: z.enum(['ac', 'any']).optional(),
      })
      .strict(),
    ['scheduler.background'],
    'write',
  ),
  'scheduler.cancel': def(z.object({ id }).strict(), ['scheduler.background'], 'write'),
  'scheduler.list': def(none, ['scheduler.background'], 'read'),
  // lifecycle / log / environment
  'lifecycle.ready': def(none, [], 'other'),
  'lifecycle.heartbeat': def(none, [], 'other'),
  /** `activate` threw. After an update this brings the previous version back. */
  'lifecycle.failed': def(z.object({ message: z.string().max(500) }).strict(), [], 'other'),
  'log.debug': def(z.object({ message: z.string().max(2000) }).strict(), [], 'other', {
    view: true,
  }),
  'log.info': def(z.object({ message: z.string().max(2000) }).strict(), [], 'other', {
    view: true,
  }),
  'log.warn': def(z.object({ message: z.string().max(2000) }).strict(), [], 'other', {
    view: true,
  }),
  'log.error': def(z.object({ message: z.string().max(2000) }).strict(), [], 'other', {
    view: true,
  }),
  'environment.get': def(none, [], 'read', { view: true }),
  // ai
  'ai.complete': def(
    z
      .object({
        prompt: z.string().min(1).max(20000),
        schema: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    ['ai.invoke'],
    'network',
  ),
  'ai.extract': def(
    z
      .object({ text: z.string().min(1).max(20000), schema: z.record(z.string(), z.unknown()) })
      .strict(),
    ['ai.invoke'],
    'network',
  ),
} satisfies Record<string, MethodDef>;

export type MethodName = keyof typeof METHODS;

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(METHODS, name);
}

export function methodDef(name: string): MethodDef | undefined {
  return isMethodName(name) ? METHODS[name] : undefined;
}

/** Methods deferred to later versions: names are reserved so extensions cannot squat on them. */
export const RESERVED_NAMESPACES = [
  'attachments',
  'collections',
  'groups',
  'catalog',
  'search',
] as const;
