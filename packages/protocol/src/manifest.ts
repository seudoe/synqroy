/**
 * The extension manifest (`manifestVersion: 1`, prompt 05 Appendix A and prompt 06 §3.2). One
 * schema, shared by the host's installer, the CLI's `validate` and the future marketplace check.
 */
import { z } from 'zod';
import { CAPABILITIES, type Capability } from './capabilities.js';
import { isValidRange, parseSemVer, satisfies } from './version.js';

export const EXTENSION_ID = /^[a-z][a-z0-9-]{1,38}\.[a-z][a-z0-9-]{1,38}$/;

/** Limits per manifest (prompt 05 §4.2). */
export const MANIFEST_LIMITS = {
  commands: 200,
  views: 10,
  statusItems: 10,
  menuEntries: 200,
  keybindings: 200,
  itemFields: 20,
  jobs: 20,
  authProviders: 5,
  places: 20,
  origins: 20,
  transmits: 40,
  activationEvents: 50,
  sharedData: 5,
  text: 200,
} as const;

const text = (max: number = MANIFEST_LIMITS.text): z.ZodString => z.string().min(1).max(max);
const localId = z.string().regex(/^[a-zA-Z][\w.-]{0,63}$/, 'Use letters, digits, ".", "_" or "-"');
const relPath = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !/^[a-zA-Z]:/.test(p) &&
      !p.split('/').some((s) => s === '..' || s === '.' || s === '') &&
      !p.includes('\0'),
    'Use a relative path inside the package, with "/" separators',
  );

export const ICON_NAMES = [
  'calendar',
  'clock',
  'sync',
  'cloud',
  'check',
  'alert',
  'info',
  'link',
  'list',
  'star',
  'tag',
  'folder',
  'mail',
  'user',
  'settings',
  'bolt',
] as const;

/** Prefixes extensions may not use in status text (prompt 05 §9). */
export const RESERVED_STATUS_PREFIXES = [
  'system',
  'synqroy',
  'sync',
  'security',
  'update',
] as const;

const CommandSchema = z
  .object({
    id: localId,
    title: text(100),
    category: text(50).optional(),
    when: text(200).optional(),
  })
  .strict();
const MENU_LOCATIONS = [
  'item/context',
  'directory/context',
  'calendar/toolbar',
  'view/title',
  'extension/mount/context',
] as const;
const MenuEntrySchema = z
  .object({ command: localId, when: text(200).optional(), group: text(50).optional() })
  .strict();
const ViewSchema = z
  .object({
    id: localId,
    title: text(80),
    /** `sidebar` and `panel` are tabs the person can move; `main` is a page of its own. */
    location: z.enum(['sidebar', 'panel', 'main']),
    entry: relPath,
    /** A small `.svg` in the package, the tab\'s icon in the activity bar and the panel. */
    icon: relPath
      .refine((p) => p.toLowerCase().endsWith('.svg'), 'The icon must be an .svg file.')
      .optional(),
  })
  .strict();
const StatusSchema = z
  .object({
    id: localId,
    text: z.string().max(40).optional(),
    tooltip: z.string().max(200).optional(),
    icon: z.enum(ICON_NAMES).optional(),
    command: localId.optional(),
  })
  .strict();
const SettingsSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.string(), z.record(z.string(), z.unknown())),
    required: z.array(z.string()).optional(),
    title: z.string().max(100).optional(),
  })
  .strict();
const KeybindingSchema = z
  .object({ command: localId, key: text(40), when: text(200).optional() })
  .strict();
const ItemFieldSchema = z
  .object({
    label: text(60),
    pointer: z.string().regex(/^(\/[^/]*)+$/, 'A JSON pointer such as /status'),
    type: z.enum(['text', 'url', 'number', 'date', 'badge']),
  })
  .strict();
const MountSchema = z
  .object({ displayName: text(60), defaultParent: z.string().max(200).optional() })
  .strict();
/**
 * A place events can be created in. The extension names the place on each event and says where it
 * goes by default; the person can send it somewhere else in Settings.
 */
const PlaceSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Use lowercase letters, digits and "-"'),
    title: text(60),
    /** Where it goes inside the extension's own folder, e.g. `Codeforces` or `Contests/Codeforces`. */
    path: z
      .string()
      .max(200)
      .refine(
        (p) => p.split('/').every((s) => s.trim().length > 0 && s.trim().length <= 80),
        'Use folder names separated by "/"',
      )
      .optional(),
    /** A folder made for this place gets a colour far from the ones already in the calendar. */
    color: z.literal('auto').optional(),
  })
  .strict();
const JobSchema = z
  .object({
    id: localId,
    every: z.string().regex(/^P(T(\d+H)?(\d+M)?(\d+S)?|\d+D)$/, 'An ISO-8601 duration, e.g. PT1H'),
    jitter: z
      .string()
      .regex(/^PT(\d+H)?(\d+M)?(\d+S)?$/)
      .optional(),
    requires: z.enum(['network', 'none']).default('none'),
    runOn: z.enum(['ac', 'any']).default('any'),
  })
  .strict();
const AuthProviderSchema = z
  .object({
    id: localId,
    label: text(60),
    flow: z.enum(['code_pkce', 'device']),
    authorizeUrl: z.url().optional(),
    tokenUrl: z.url(),
    deviceUrl: z.url().optional(),
    scopes: z.array(text(100)).max(30),
    clientId: text(200),
  })
  .strict();

export const ACTIVATION_EVENT =
  /^(onStartupFinished|onInstall|onUpgrade|onUri|onSettingChanged|onCommand:[\w.-]+|onView:[\w.-]+|onJob:[\w.-]+)$/;

const TransmitSchema = z
  .object({
    origin: text(200),
    purpose: text(200),
    dataCategories: z
      .array(z.enum(['item.title', 'item.details', 'availability', 'settings', 'none']))
      .min(1)
      .max(5),
  })
  .strict();

/** A public address everyone reads alike, which the marketplace server may fetch once for all. */
const SharedDataSchema = z
  .object({
    url: z.url().max(500),
    maxAgeMinutes: z.number().int().min(15).max(10_080),
  })
  .strict();

export const ManifestSchema = z
  .object({
    $schema: z.string().max(300).optional(),
    manifestVersion: z.literal(1),
    id: z.string().regex(EXTENSION_ID, 'Use publisher.name in lowercase'),
    displayName: text(60),
    version: z.string().refine((v) => parseSemVer(v) !== undefined, 'Use a SemVer version'),
    description: text(500),
    icon: relPath.optional(),
    license: text(80).optional(),
    repository: z.url().optional(),
    categories: z.array(text(30)).max(5).optional(),
    keywords: z.array(text(30)).max(10).optional(),
    engines: z
      .object({
        synqroy: z.string().refine(isValidRange, 'Use a version range such as ^1.0.0'),
        api: z.string().refine(isValidRange, 'Use a version range such as ^1.0.0'),
      })
      .strict(),
    main: relPath,
    ui: z.array(relPath).max(20).optional(),
    platforms: z.array(z.enum(['desktop', 'web', 'mobile'])).min(1),
    capabilities: z
      .object({
        required: z.array(z.enum(CAPABILITIES)).default([]),
        optional: z.array(z.enum(CAPABILITIES)).default([]),
      })
      .strict(),
    network: z
      .object({ origins: z.array(text(200)).max(MANIFEST_LIMITS.origins) })
      .strict()
      .default({ origins: [] }),
    privacy: z
      .object({ transmits: z.array(TransmitSchema).max(MANIFEST_LIMITS.transmits) })
      .strict()
      .default({ transmits: [] }),
    sharedData: z.array(SharedDataSchema).max(MANIFEST_LIMITS.sharedData).optional(),
    activationEvents: z
      .array(z.string().regex(ACTIVATION_EVENT, 'Unknown activation event'))
      .max(MANIFEST_LIMITS.activationEvents)
      .default([]),
    contributes: z
      .object({
        commands: z.array(CommandSchema).max(MANIFEST_LIMITS.commands).default([]),
        menus: z
          .partialRecord(
            z.enum(MENU_LOCATIONS),
            z.array(MenuEntrySchema).max(MANIFEST_LIMITS.menuEntries),
          )
          .default({}),
        activityBar: z
          .object({ id: localId, title: text(40), icon: relPath.optional() })
          .strict()
          .optional(),
        views: z.array(ViewSchema).max(MANIFEST_LIMITS.views).default([]),
        statusBar: z.array(StatusSchema).max(MANIFEST_LIMITS.statusItems).default([]),
        settings: SettingsSchema.optional(),
        keybindings: z.array(KeybindingSchema).max(MANIFEST_LIMITS.keybindings).default([]),
        itemFields: z.array(ItemFieldSchema).max(MANIFEST_LIMITS.itemFields).default([]),
        mount: MountSchema.optional(),
        places: z.array(PlaceSchema).max(MANIFEST_LIMITS.places).default([]),
        jobs: z.array(JobSchema).max(MANIFEST_LIMITS.jobs).default([]),
        authProviders: z.array(AuthProviderSchema).max(MANIFEST_LIMITS.authProviders).default([]),
      })
      .strict()
      .default({
        commands: [],
        menus: {},
        views: [],
        statusBar: [],
        keybindings: [],
        itemFields: [],
        places: [],
        jobs: [],
        authProviders: [],
      }),
    retainContextWhenHidden: z.boolean().optional(),
    enabledApiProposals: z.array(text(60)).max(20).optional(),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

// ---- extra rules ------------------------------------------------------------------------------

export interface ManifestIssue {
  readonly severity: 'error' | 'warning';
  /** JSON pointer, e.g. `/network/origins/0`. */
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
}

export interface ValidateOptions {
  /** Promote warnings to errors (the CLI's `--strict`). */
  readonly strict?: boolean;
  /** Development installs may use `http://localhost` origins. */
  readonly dev?: boolean;
}

export type ManifestResult =
  | { readonly ok: true; readonly value: Manifest; readonly warnings: readonly ManifestIssue[] }
  | { readonly ok: false; readonly issues: readonly ManifestIssue[] };

const pointer = (path: readonly PropertyKey[]): string =>
  path.length === 0
    ? ''
    : '/' + path.map((p) => String(p).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');

/** `https://host[:port]` or `https://*.host`: no path, credentials, query or IP literal. */
export function parseOrigin(
  origin: string,
  dev: boolean,
):
  | { readonly ok: true; readonly wildcard: boolean; readonly host: string }
  | { readonly ok: false; readonly reason: string } {
  if (dev && /^http:\/\/localhost(:\d{1,5})?$/.test(origin)) {
    return { ok: true, wildcard: false, host: 'localhost' };
  }
  const m =
    /^https:\/\/(\*\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(:\d{1,5})?$/.exec(
      origin,
    );
  if (m === null) {
    return {
      ok: false,
      reason: 'Use https://host, https://host:port or https://*.host with no path or credentials',
    };
  }
  const host = m[2] ?? '';
  if (/^\d+(\.\d+){3}$/.test(host)) return { ok: false, reason: 'IP addresses are not allowed' };
  return { ok: true, wildcard: m[1] !== undefined, host };
}

function durationSeconds(d: string): number {
  const days = /^P(\d+)D$/.exec(d);
  if (days !== null) return Number(days[1]) * 86400;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d);
  if (m === null) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

function covers(origin: string, url: URL): boolean {
  const o = parseOrigin(origin, false);
  if (!o.ok) return false;
  return o.wildcard ? url.hostname.endsWith(`.${o.host}`) : url.origin === new URL(origin).origin;
}

function crossChecks(m: Manifest, opts: ValidateOptions): ManifestIssue[] {
  const out: ManifestIssue[] = [];
  const add = (
    severity: ManifestIssue['severity'],
    path: string,
    message: string,
    hint?: string,
  ): void => {
    out.push({ severity, path, message, ...(hint === undefined ? {} : { hint }) });
  };

  const both = m.capabilities.required.filter((c) => m.capabilities.optional.includes(c));
  for (const c of both) {
    add('error', '/capabilities', `"${c}" is both required and optional`, 'List it in one place.');
  }
  const declared = new Set<Capability>([...m.capabilities.required, ...m.capabilities.optional]);
  for (const list of ['required', 'optional'] as const) {
    const all = m.capabilities[list];
    for (const c of new Set(all.filter((x, i) => all.indexOf(x) !== i))) {
      add('error', `/capabilities/${list}`, `"${c}" is listed twice`, 'Remove one.');
    }
  }

  // network
  const origins: string[] = [];
  m.network.origins.forEach((o, i) => {
    const r = parseOrigin(o, opts.dev === true);
    if (!r.ok) add('error', `/network/origins/${String(i)}`, r.reason);
    else origins.push(o);
  });
  if (new Set(m.network.origins).size !== m.network.origins.length) {
    add('error', '/network/origins', 'Origins must be unique');
  }
  if (m.network.origins.length > 0 && !declared.has('network')) {
    add(
      'error',
      '/capabilities/required',
      'Origins are declared but "network" is not',
      "Add 'network' to capabilities.required",
    );
  }
  for (const o of m.network.origins) {
    if (!m.privacy.transmits.some((t) => t.origin === o)) {
      add(
        'error',
        `/privacy/transmits`,
        `No disclosure for ${o}`,
        `Add a privacy.transmits entry for ${o} saying what is sent and why.`,
      );
    }
  }
  m.privacy.transmits.forEach((t, i) => {
    if (!m.network.origins.includes(t.origin)) {
      add(
        'warning',
        `/privacy/transmits/${String(i)}/origin`,
        `${t.origin} is not in network.origins`,
      );
    }
  });

  // shared data
  (m.sharedData ?? []).forEach((s, i) => {
    const url = new URL(s.url);
    const at = `/sharedData/${String(i)}/url`;
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      add('error', at, 'Use an https address without a name or password');
    } else if (!origins.some((o) => covers(o, url))) {
      add('error', at, `${url.origin} is not in network.origins`);
    }
  });

  // commands
  const commandIds = new Set(m.contributes.commands.map((c) => c.id));
  m.contributes.commands.forEach((c, i) => {
    if (!c.id.startsWith(`${m.id}.`)) {
      add(
        'error',
        `/contributes/commands/${String(i)}/id`,
        `Command ids start with "${m.id}."`,
        `Rename to ${m.id}.${c.id}`,
      );
    }
  });
  if (commandIds.size !== m.contributes.commands.length) {
    add('error', '/contributes/commands', 'Command ids must be unique');
  }
  if (m.contributes.commands.length > 0 && !declared.has('commands')) {
    add(
      'warning',
      '/capabilities/required',
      'Commands are contributed but "commands" is not declared',
      "Add 'commands' to capabilities.required",
    );
  }
  for (const [loc, entries] of Object.entries(m.contributes.menus)) {
    entries.forEach((e, i) => {
      if (!commandIds.has(e.command)) {
        add(
          'error',
          `/contributes/menus/${loc}/${String(i)}/command`,
          `Unknown command "${e.command}"`,
        );
      }
    });
  }
  m.contributes.keybindings.forEach((k, i) => {
    if (!commandIds.has(k.command)) {
      add(
        'error',
        `/contributes/keybindings/${String(i)}/command`,
        `Unknown command "${k.command}"`,
      );
    }
  });
  m.contributes.statusBar.forEach((s, i) => {
    if (s.command !== undefined && !commandIds.has(s.command)) {
      add('error', `/contributes/statusBar/${String(i)}/command`, `Unknown command "${s.command}"`);
    }
    const lower = (s.text ?? '').trim().toLowerCase();
    if (RESERVED_STATUS_PREFIXES.some((p) => lower.startsWith(p))) {
      add(
        'error',
        `/contributes/statusBar/${String(i)}/text`,
        'Status text cannot start with a reserved name',
      );
    }
  });

  // views
  const ui = new Set(m.ui ?? []);
  m.contributes.views.forEach((v, i) => {
    if (!ui.has(v.entry)) {
      add('error', `/contributes/views/${String(i)}/entry`, `"${v.entry}" is not listed in "ui"`);
    }
    const cap = v.location === 'main' ? 'views.main' : 'views.sidebar';
    if (!declared.has(cap)) {
      add(
        'warning',
        '/capabilities/required',
        `A ${v.location} view needs "${cap}"`,
        `Add '${cap}' to capabilities.required`,
      );
    }
  });
  const viewIds = new Set(m.contributes.views.map((v) => v.id));

  // jobs
  m.contributes.jobs.forEach((j, i) => {
    if (durationSeconds(j.every) < 15 * 60) {
      add(
        'error',
        `/contributes/jobs/${String(i)}/every`,
        'Jobs run at most every 15 minutes (PT15M)',
      );
    }
    if (!declared.has('scheduler.background')) {
      add(
        'warning',
        '/capabilities/required',
        'Jobs need "scheduler.background"',
        "Add 'scheduler.background' to capabilities.required",
      );
    }
    if (j.requires === 'network' && !declared.has('network')) {
      add(
        'warning',
        `/contributes/jobs/${String(i)}/requires`,
        'The job needs the network but "network" is not declared',
      );
    }
  });
  const jobIds = new Set(m.contributes.jobs.map((j) => j.id));

  // activation events must reference contributions
  m.activationEvents.forEach((e, i) => {
    const [kind, id] = e.split(':');
    const bad =
      (kind === 'onCommand' && id !== undefined && !commandIds.has(id)) ||
      (kind === 'onView' && id !== undefined && !viewIds.has(id)) ||
      (kind === 'onJob' && id !== undefined && !jobIds.has(id));
    if (bad)
      add(
        'error',
        `/activationEvents/${String(i)}`,
        `"${e}" refers to something this extension does not contribute`,
      );
  });

  // auth
  if (m.contributes.authProviders.length > 0 && !declared.has('auth.oauth')) {
    add(
      'warning',
      '/capabilities/required',
      'Auth providers need "auth.oauth"',
      "Add 'auth.oauth' to capabilities.required",
    );
  }
  m.contributes.authProviders.forEach((p, i) => {
    for (const key of ['tokenUrl', 'authorizeUrl', 'deviceUrl'] as const) {
      const u = p[key];
      if (u === undefined) continue;
      let origin: string;
      try {
        origin = new URL(u).origin;
      } catch {
        continue;
      }
      if (!origins.includes(origin) && !origins.some((o) => wildcardMatches(o, origin))) {
        add(
          'error',
          `/contributes/authProviders/${String(i)}/${key}`,
          `${origin} must be listed in network.origins`,
        );
      }
    }
  });

  // reserved capabilities
  for (const c of m.capabilities.required) {
    if (c === 'attachments.read')
      add('error', '/capabilities/required', `"${c}" is not available yet`);
  }

  // storage / mount
  if (m.contributes.settings !== undefined && !declared.has('storage')) {
    add(
      'warning',
      '/capabilities/required',
      'Settings are contributed but "storage" is not declared',
    );
  }
  if (m.enabledApiProposals !== undefined && opts.dev !== true) {
    add('warning', '/enabledApiProposals', 'Proposed APIs only work in development installs');
  }
  if (m.engines.api.length === 0) add('error', '/engines/api', 'Missing engines.api');
  // places
  const placeIds = new Set<string>();
  m.contributes.places.forEach((p, i) => {
    if (placeIds.has(p.id))
      add('error', `/contributes/places/${String(i)}/id`, `Two places are called "${p.id}"`);
    placeIds.add(p.id);
  });
  if (m.contributes.places.length > 0) {
    if (satisfies('1.0.0', m.engines.api)) {
      add(
        'error',
        '/engines/api',
        'Places need extension API 1.1.0 or newer: use "^1.1.0" so older apps say so plainly',
      );
    }
    if (!declared.has('items.provide')) {
      add('warning', '/capabilities/required', 'Places are declared but "items.provide" is not');
    }
  }
  return out;
}

/** Does `pattern` (an approved origin, possibly `https://*.host`) match `origin`? */
export function wildcardMatches(pattern: string, origin: string): boolean {
  if (pattern === origin) return true;
  const m = /^https:\/\/\*\.(.+?)(:\d+)?$/.exec(pattern);
  if (m === null) return false;
  const o = /^https:\/\/([^:/]+)(:\d+)?$/.exec(origin);
  if (o === null) return false;
  const host = o[1] ?? '';
  return host.endsWith(`.${m[1] ?? ''}`) && (m[2] ?? '') === (o[2] ?? '');
}

/**
 * Shape + rules. Errors block an install; warnings are listed (and block under `strict`).
 */
export function validateManifest(json: unknown, opts: ValidateOptions = {}): ManifestResult {
  const parsed = ManifestSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        severity: 'error' as const,
        path: pointer(i.path),
        message: i.message,
      })),
    };
  }
  const extra = crossChecks(parsed.data, opts);
  const strict = opts.strict === true;
  const issues = extra.map((i) =>
    strict && i.severity === 'warning' ? { ...i, severity: 'error' as const } : i,
  );
  const errors = issues.filter((i) => i.severity === 'error');
  if (errors.length > 0) return { ok: false, issues };
  return { ok: true, value: parsed.data, warnings: issues };
}
