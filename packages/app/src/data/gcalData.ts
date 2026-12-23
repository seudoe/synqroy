/**
 * The calendar's half of the Google Calendar sync (built in, prompt-free): which item is which event,
 * what has to go to Google, and what came from it. The desktop's sync loop in the main process asks
 * for a plan, talks to Google, and reports back; nothing here touches the network.
 *
 * Every item is compared with the revision it had when it was last matched, so a missed change, a
 * crash half way, or a lost link mends itself on the next run instead of making copies.
 */
import { getItem, listDirectories } from '@synqroy/host/queries';
import { findDuplicate, type IanaZone, type Instant, type Item } from '@synqroy/core';
import { contentKey, fromGoogle, toGoogle, type GoogleEvent } from '../control/gcalMap.js';
import type { IpcResult } from '../ipc/define.js';
import { sameDay } from './captureData.js';
import type { DataService } from './service.js';

const LANDING_NAME = 'Google Calendar';
/** How many changes one plan holds; the loop asks again for the rest. */
const PLAN_LIMIT = 100;

const done = (value: unknown): IpcResult<unknown> => ({ ok: true, value });
const refuse = (message: string): IpcResult<unknown> => ({
  ok: false,
  error: { code: 'VALIDATION_FAILED', message },
});

export interface GcalConfig {
  enabled: boolean;
  calendarId: string;
  calendarZone: string;
  /** `all` folders, or only the folders in `folders` and what is inside them. */
  mode: 'all' | 'only';
  folders: string[];
  account: string;
  lastSync: string;
  lastError: string;
}

const DEFAULTS: GcalConfig = {
  enabled: false,
  calendarId: 'primary',
  calendarZone: 'UTC',
  mode: 'all',
  folders: [],
  account: '',
  lastSync: '',
  lastError: '',
};

export interface PlanEntry {
  itemId: string;
  revision: number;
  hash: string;
  googleId?: string;
  event: GoogleEvent;
}

export interface Plan {
  creates: PlanEntry[];
  updates: PlanEntry[];
  deletes: { itemId: string; googleId: string }[];
  /** There is more than this plan holds. */
  more: boolean;
}

export interface RemoteResult {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
}

interface LinkRow {
  item_id: string;
  google_id: string;
  etag: string | null;
  revision: number;
  hash: string;
}

const externalKey = (calendarId: string, googleId: string): string =>
  `gcal:${calendarId}:${googleId}`;

/** The id of the event an item came from, when it came from this calendar. */
function originOf(item: Item, calendarId: string): string | undefined {
  const prefix = `gcal:${calendarId}:`;
  const id = item.source.externalId;
  return id?.startsWith(prefix) === true ? id.slice(prefix.length) : undefined;
}

function meta(svc: DataService, key: string): string | undefined {
  const v = svc.db.get('SELECT value FROM gcal_meta WHERE key = ?', [key])?.value;
  return typeof v === 'string' ? v : undefined;
}
function setMeta(svc: DataService, key: string, value: string | undefined): void {
  if (value === undefined) svc.db.run('DELETE FROM gcal_meta WHERE key = ?', [key]);
  else svc.db.run('INSERT OR REPLACE INTO gcal_meta(key, value) VALUES (?, ?)', [key, value]);
}

export function readConfig(svc: DataService): GcalConfig {
  const raw = meta(svc, 'config');
  if (raw === undefined) return { ...DEFAULTS };
  try {
    return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<GcalConfig>) };
  } catch {
    return { ...DEFAULTS };
  }
}

function writeConfig(svc: DataService, patch: Record<string, unknown>): GcalConfig | string {
  const next = { ...readConfig(svc) };
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'enabled':
        if (typeof value !== 'boolean') return 'enabled must be true or false.';
        next.enabled = value;
        break;
      case 'mode':
        if (value !== 'all' && value !== 'only') return 'mode must be all or only.';
        next.mode = value;
        break;
      case 'folders':
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
          return 'folders must be a list of folder ids.';
        }
        next.folders = [...new Set(value as string[])];
        break;
      case 'calendarId':
      case 'calendarZone':
      case 'account':
      case 'lastSync':
      case 'lastError':
        if (typeof value !== 'string' || value.length > 300) return `${key} must be short text.`;
        next[key] = value;
        break;
      default:
        return `${key} is not a setting.`;
    }
  }
  setMeta(svc, 'config', JSON.stringify(next));
  return next;
}

/** The folders that count: the chosen ones and everything inside them; null when all count. */
function allowedFolders(svc: DataService, config: GcalConfig): Set<string> | null {
  if (config.mode === 'all') return null;
  const all = listDirectories(svc.db, false);
  const allowed = new Set(config.folders);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of all) {
      if (d.parentId !== null && allowed.has(d.parentId) && !allowed.has(d.id)) {
        allowed.add(d.id);
        grew = true;
      }
    }
  }
  return allowed;
}

function eligible(item: Item, config: GcalConfig, allowed: Set<string> | null): boolean {
  if (item.hidden === true) return false;
  // What came from this calendar goes back to it wherever the person put it.
  if (originOf(item, config.calendarId) !== undefined) return true;
  if (allowed === null) return true;
  return item.directoryId !== null && allowed.has(item.directoryId);
}

function link(svc: DataService, row: LinkRow & { calendarId: string }): void {
  svc.db.run(
    `INSERT OR REPLACE INTO gcal_links(item_id, calendar_id, google_id, etag, revision, hash, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      row.item_id,
      row.calendarId,
      row.google_id,
      row.etag,
      row.revision,
      row.hash,
      new Date().toISOString(),
    ],
  );
}

/** How long a note about an event whose item has not arrived yet is kept. */
const GHOST_DAYS = 30;

/**
 * An event this app sent earlier was read before its item was here again (after a reinstall the
 * account brings the items back a little later). It came in as a copy; when the real item turns up,
 * the copy goes and the item takes its place in Google, so neither side ends up with two.
 */
function settleGhosts(svc: DataService): void {
  const config = readConfig(svc);
  for (const r of svc.db.all("SELECT key, value FROM gcal_meta WHERE key LIKE 'ghost:%'")) {
    const key = String(r.key);
    const itemId = key.slice('ghost:'.length);
    const [googleId = '', at = ''] = String(r.value).split('|');
    if (Date.now() - Date.parse(at) > GHOST_DAYS * 86_400_000) {
      setMeta(svc, key, undefined);
      continue;
    }
    const item = getItem(svc.db, itemId);
    if (item === undefined || item.deletedAt !== undefined) continue;
    if (svc.db.get('SELECT 1 AS x FROM gcal_links WHERE item_id = ?', [itemId]) !== undefined) {
      setMeta(svc, key, undefined);
      continue;
    }
    const copy = svc.db.get(
      'SELECT item_id FROM gcal_links WHERE calendar_id = ? AND google_id = ?',
      [config.calendarId, googleId],
    )?.item_id;
    if (typeof copy === 'string' && copy !== itemId) {
      svc.db.run('DELETE FROM gcal_links WHERE item_id = ?', [copy]);
      const gone = getItem(svc.db, copy);
      // Only a copy that came from Google is removed; anything else stays as it is.
      if (gone?.source.externalId?.startsWith('gcal:') === true) svc.itemsDelete({ ids: [copy] });
    }
    link(svc, {
      item_id: itemId,
      calendarId: config.calendarId,
      google_id: googleId,
      etag: null,
      revision: item.revision,
      hash: '',
    });
    setMeta(svc, key, undefined);
  }
}

function plan(svc: DataService): Plan {
  settleGhosts(svc);
  const config = readConfig(svc);
  const allowed = allowedFolders(svc, config);
  const out: Plan = { creates: [], updates: [], deletes: [], more: false };
  const held = (): number => out.creates.length + out.updates.length + out.deletes.length;

  const rows = svc.db.all(
    `SELECT i.id AS id, i.revision AS revision, i.deleted_at AS deleted_at,
            l.google_id AS google_id, l.revision AS l_rev, l.hash AS l_hash
       FROM items i LEFT JOIN gcal_links l ON l.item_id = i.id
      WHERE l.item_id IS NOT NULL OR i.deleted_at IS NULL`,
  );
  for (const r of rows) {
    if (held() >= PLAN_LIMIT) {
      out.more = true;
      break;
    }
    const id = String(r.id);
    const revision = Number(r.revision);
    const googleId = typeof r.google_id === 'string' ? r.google_id : undefined;
    if (r.deleted_at !== null) {
      if (googleId !== undefined) out.deletes.push({ itemId: id, googleId });
      continue;
    }
    if (googleId !== undefined && Number(r.l_rev) === revision) continue;
    const item = getItem(svc.db, id);
    if (item === undefined) continue;
    if (!eligible(item, config, allowed)) {
      // Moved out of the chosen folders, or unchecked: it leaves Google too.
      if (googleId !== undefined) out.deletes.push({ itemId: id, googleId });
      continue;
    }
    const hash = contentKey(item);
    if (googleId !== undefined) {
      if (hash === r.l_hash) {
        // Only what Google never sees changed (colour, tags…): nothing to send.
        svc.db.run('UPDATE gcal_links SET revision = ? WHERE item_id = ?', [revision, id]);
      } else {
        out.updates.push({
          itemId: id,
          revision,
          hash,
          googleId,
          event: toGoogle(item, 'patch'),
        });
      }
      continue;
    }
    const origin = originOf(item, config.calendarId);
    if (origin !== undefined) {
      // It came from Google and the link was lost: match it again, send nothing.
      link(svc, {
        item_id: id,
        calendarId: config.calendarId,
        google_id: origin,
        etag: null,
        revision,
        hash,
      });
      continue;
    }
    out.creates.push({ itemId: id, revision, hash, event: toGoogle(item, 'insert') });
  }

  // Items that are gone for good.
  for (const r of svc.db.all(
    'SELECT item_id, google_id FROM gcal_links WHERE item_id NOT IN (SELECT id FROM items)',
  )) {
    if (held() >= PLAN_LIMIT) {
      out.more = true;
      break;
    }
    out.deletes.push({ itemId: String(r.item_id), googleId: String(r.google_id) });
  }
  return out;
}

/** The folder where events made in Google arrive; made again if it was removed. */
function landingFolder(svc: DataService): string | null {
  const known = meta(svc, 'landing');
  const dirs = listDirectories(svc.db, false);
  if (known !== undefined && dirs.some((d) => d.id === known)) return known;
  for (let n = 0; n < 20; n++) {
    const name = n === 0 ? LANDING_NAME : `${LANDING_NAME} (${String(n + 1)})`;
    const made = svc.directoriesCreate({ parentId: null, name });
    if (made.ok) {
      setMeta(svc, 'landing', made.value.id);
      return made.value.id;
    }
  }
  return null;
}

const FIELDS = [
  'title',
  'description',
  'location',
  'temporal',
  'recurrence',
  'availability',
] as const;

function remote(svc: DataService, events: readonly GoogleEvent[]): RemoteResult {
  const config = readConfig(svc);
  const result: RemoteResult = { created: 0, updated: 0, deleted: 0, skipped: 0 };
  for (const ev of events) {
    const googleId = ev.id;
    if (googleId === undefined) {
      result.skipped++;
      continue;
    }
    const known = svc.db.get(
      'SELECT item_id, google_id, etag, revision, hash FROM gcal_links WHERE calendar_id = ? AND google_id = ?',
      [config.calendarId, googleId],
    ) as LinkRow | undefined;

    if (ev.status === 'cancelled') {
      if (known === undefined) continue;
      const item = getItem(svc.db, known.item_id);
      if (item !== undefined && item.deletedAt === undefined && item.locked !== true) {
        svc.itemsDelete({ ids: [known.item_id] });
        result.deleted++;
      }
      svc.db.run('DELETE FROM gcal_links WHERE item_id = ?', [known.item_id]);
      continue;
    }

    if (known !== undefined) {
      if (known.etag !== null && known.etag === ev.etag) continue; // what this app just sent
      const item = getItem(svc.db, known.item_id);
      if (item === undefined || item.deletedAt !== undefined) continue;
      if (item.locked === true) {
        // Made by an extension: Google gets the copy, and its changes stay there.
        svc.db.run('UPDATE gcal_links SET etag = ? WHERE item_id = ?', [
          ev.etag ?? null,
          known.item_id,
        ]);
        result.skipped++;
        continue;
      }
      const changedHere = item.revision !== known.revision;
      const remoteStamp = Date.parse(ev.updated ?? '');
      if (changedHere && !(remoteStamp > Date.parse(item.updatedAt))) {
        // Both changed; the later edit wins, and it is the one made here. It goes out next run.
        svc.db.run('UPDATE gcal_links SET etag = ? WHERE item_id = ?', [
          ev.etag ?? null,
          known.item_id,
        ]);
        result.skipped++;
        continue;
      }
      const got = fromGoogle(ev, config.calendarZone);
      if (got === undefined) {
        result.skipped++;
        continue;
      }
      const incoming: Record<string, unknown> = { ...got };
      const removeFields = FIELDS.filter((f) => incoming[f] === undefined);
      const changes = Object.fromEntries(
        FIELDS.filter((f) => incoming[f] !== undefined).map((f) => [f, incoming[f]]),
      );
      const updated = svc.itemsUpdate({
        id: known.item_id,
        changes: { ...changes, semanticType: got.semanticType },
        removeFields: [...removeFields],
      });
      if (!updated.ok) {
        result.skipped++;
        continue;
      }
      link(svc, {
        item_id: known.item_id,
        calendarId: config.calendarId,
        google_id: googleId,
        etag: ev.etag ?? null,
        revision: updated.value.revision,
        hash: contentKey(updated.value),
      });
      result.updated++;
      continue;
    }

    // An event this app sent earlier whose link was lost: match it again.
    const mine = ev.extendedProperties?.private?.synqroyId;
    if (mine !== undefined) {
      const item = getItem(svc.db, mine);
      const taken = svc.db.get('SELECT 1 AS x FROM gcal_links WHERE item_id = ?', [mine]);
      if (item !== undefined && item.deletedAt === undefined && taken === undefined) {
        link(svc, {
          item_id: mine,
          calendarId: config.calendarId,
          google_id: googleId,
          etag: ev.etag ?? null,
          revision: item.revision,
          hash: '',
        });
        continue;
      }
    }

    const got = fromGoogle(ev, config.calendarZone);
    if (got === undefined) {
      result.skipped++;
      continue;
    }
    // Already here without a link (after a reinstall or a reset): match it, never copy it.
    const same = findHere(svc, config, googleId, got);
    if (same !== undefined) {
      link(svc, {
        item_id: same.id,
        calendarId: config.calendarId,
        google_id: googleId,
        etag: ev.etag ?? null,
        revision: same.revision,
        hash: '',
      });
      result.skipped++;
      continue;
    }
    // This app sent it, but its item is not here yet: remember, and swap the copy for it later.
    if (mine !== undefined) {
      setMeta(svc, `ghost:${mine}`, `${googleId}|${new Date().toISOString()}`);
    }
    const folder = landingFolder(svc);
    const created = svc.itemsCreateFrom({
      draft: { ...got, directoryId: folder },
      source: { kind: 'import', externalId: externalKey(config.calendarId, googleId) },
    });
    if (!created.ok) {
      result.skipped++;
      continue;
    }
    link(svc, {
      item_id: created.value.id,
      calendarId: config.calendarId,
      google_id: googleId,
      etag: ev.etag ?? null,
      revision: created.value.revision,
      hash: contentKey(created.value),
    });
    result.created++;
  }
  return result;
}

/** An item here, with no link, that is this event: where it came from, or the same thing on the same day. */
function findHere(
  svc: DataService,
  config: GcalConfig,
  googleId: string,
  got: NonNullable<ReturnType<typeof fromGoogle>>,
): Item | undefined {
  const unlinked = (id: string): boolean =>
    svc.db.get('SELECT 1 AS x FROM gcal_links WHERE item_id = ?', [id]) === undefined;
  const key = externalKey(config.calendarId, googleId);
  const origin = svc.db.get(
    'SELECT id FROM items WHERE deleted_at IS NULL AND source_external_id = ?',
    [key],
  )?.id;
  if (typeof origin === 'string' && unlinked(origin)) {
    const item = getItem(svc.db, origin);
    if (item !== undefined) return item;
  }
  const zone = config.calendarZone as IanaZone;
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') as Instant;
  const candidates = sameDay(svc, { ...got, priority: 'normal' } as never, zone, now).filter(
    (i) => i.deletedAt === undefined && i.locked !== true && i.hidden !== true && unlinked(i.id),
  );
  return findDuplicate(got, candidates, zone);
}

/**
 * Items that are the same thing twice (same title, same time) where sync had a hand in at least one,
 * for example after a reinstall that doubled everything. Returns the ids to remove: of each group the
 * one that is matched with Google stays (or, failing that, the oldest). Events made by extensions
 * and anything the person made twice on their own are left alone.
 */
function duplicates(svc: DataService): string[] {
  const rows = svc.db.all(
    `SELECT i.seq AS seq, i.id AS id, i.title AS title, i.shape AS shape, i.start_ms AS s, i.end_ms AS e,
            i.start_date AS sd, i.end_date AS ed, i.recurring AS r, i.source_external_id AS ext,
            l.item_id AS linked
       FROM items i LEFT JOIN gcal_links l ON l.item_id = i.id
      WHERE i.deleted_at IS NULL AND i.managed_by IS NULL`,
  );
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = [String(r.title).trim().toLowerCase(), r.shape, r.s, r.e, r.sd, r.ed, r.r].join(
      '|',
    );
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const extras: string[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const touched = group.some(
      (r) => r.linked !== null || (typeof r.ext === 'string' && r.ext.startsWith('gcal:')),
    );
    if (!touched) continue;
    const ordered = [...group].sort(
      (a, b) =>
        Number(b.linked !== null) - Number(a.linked !== null) || Number(a.seq) - Number(b.seq),
    );
    for (const r of ordered.slice(1)) extras.push(String(r.id));
  }
  return extras;
}

interface PushedEntry {
  itemId: string;
  googleId: string;
  etag?: string;
  revision: number;
  hash: string;
}

/** The operations the main process may ask for. */
export function gcalOp(svc: DataService, op: string, args: unknown): IpcResult<unknown> {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (op) {
    case 'config':
      return done(readConfig(svc));
    case 'setConfig': {
      const next = writeConfig(svc, (a.patch ?? {}) as Record<string, unknown>);
      return typeof next === 'string' ? refuse(next) : done(next);
    }
    case 'plan':
      return done(plan(svc));
    case 'counts': {
      const linked = svc.db.get('SELECT COUNT(*) AS n FROM gcal_links')?.n;
      const p = plan(svc);
      return done({
        linked: Number(linked ?? 0),
        toSend: p.creates.length + p.updates.length,
        toRemove: p.deletes.length,
        more: p.more,
      });
    }
    case 'pushed': {
      const config = readConfig(svc);
      for (const e of (a.entries ?? []) as PushedEntry[]) {
        link(svc, {
          item_id: e.itemId,
          calendarId: config.calendarId,
          google_id: e.googleId,
          etag: e.etag ?? null,
          revision: e.revision,
          hash: e.hash,
        });
      }
      return done({});
    }
    case 'unlink': {
      for (const id of (a.itemIds ?? []) as string[]) {
        svc.db.run('DELETE FROM gcal_links WHERE item_id = ?', [id]);
      }
      return done({});
    }
    case 'remote':
      return done(remote(svc, (a.events ?? []) as GoogleEvent[]));
    case 'token': {
      const config = readConfig(svc);
      return done({ token: meta(svc, `token:${config.calendarId}`) ?? null });
    }
    case 'setToken': {
      const config = readConfig(svc);
      setMeta(svc, `token:${config.calendarId}`, typeof a.token === 'string' ? a.token : undefined);
      return done({});
    }
    case 'duplicates':
      return done({ count: duplicates(svc).length });
    case 'removeDuplicates': {
      const ids = duplicates(svc);
      if (ids.length > 0) svc.itemsDelete({ ids });
      return done({ removed: ids.length });
    }
    case 'reset': {
      // A fresh start (another calendar, or disconnecting): items stay, the matches go.
      svc.db.run('DELETE FROM gcal_links');
      svc.db.run("DELETE FROM gcal_meta WHERE key LIKE 'token:%'");
      return done({});
    }
    default:
      return refuse(`Unknown Google Calendar operation: ${op}`);
  }
}
