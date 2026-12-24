/**
 * Events an extension provides (holidays, contests): it hands over the whole set and this makes
 * the database match it. They are ordinary items with `syncMode: 'subscription'`, so views,
 * search and reminders need nothing special, but they never enter the sync outbox.
 */
import {
  OpBuilder,
  appendSortKey,
  domainError,
  err,
  isProvided,
  newDirectoryId,
  newItemId,
  newOpGroupId,
  newOpId,
  ok,
  treeOf,
  type DeviceId,
  type Directory,
  type DirectoryId,
  type Item,
  type Operation,
  type Principal,
  type UserId,
} from '@synqroy/core';
import type { ProvidedEvent, ProvidedResult } from '@synqroy/protocol';
import type { Db } from './db.js';
import { extError, type ExtError, type ExtResult } from './errors.js';
import { applyOperations, type PipelineDeps } from './pipeline.js';
import { listDirectories, newFolderColor } from './queries.js';
import { parseItem } from './store.js';

export interface ProvidedContext {
  readonly deps: PipelineDeps;
  readonly userId: UserId;
  readonly deviceId: DeviceId;
  readonly extId: string;
  readonly mountDirectoryId: string | null;
  /** The places the manifest lists, by id. */
  readonly places: ReadonlyMap<string, PlaceDef>;
  /** Whether the person trashed this item themselves; such an event stays away. */
  readonly trashedByExtension: (item: Item) => boolean;
  /** Re-checked inside the write transaction, so a revoked extension writes nothing. */
  readonly allowed: (db: Db) => boolean;
}

/** A place from the manifest: events name it, the person decides where it is. */
export interface PlaceDef {
  readonly id: string;
  readonly title: string;
  /** Folder names inside the extension's own folder, outermost first. */
  readonly path: readonly string[];
  readonly autoColor: boolean;
}

/** The places an installed manifest lists; anything malformed is skipped. */
export function placesOf(manifest: unknown): Map<string, PlaceDef> {
  const out = new Map<string, PlaceDef>();
  const list = (manifest as { contributes?: { places?: unknown } } | null)?.contributes?.places;
  if (!Array.isArray(list)) return out;
  for (const p of list as { id?: unknown; title?: unknown; path?: unknown; color?: unknown }[]) {
    if (typeof p.id !== 'string' || typeof p.title !== 'string') continue;
    const path = (typeof p.path === 'string' ? p.path : p.title)
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    out.set(p.id, {
      id: p.id,
      title: p.title,
      path: path.length > 0 ? path : [p.title.trim()],
      autoColor: p.color === 'auto',
    });
  }
  return out;
}

/** When each extension last delivered its events, for "Updated 3 days ago". */
export const providedAtKey = (extId: string): string => `provided_at:${extId}`;

const externalId = (collection: string, id: string): string => `provided:${collection}:${id}`;

/** What the extension decides on every delivery. Anything not listed stays as the person left it. */
const REPLACED = [
  'title',
  'description',
  'location',
  'url',
  'temporal',
  'recurrence',
  'semanticType',
  'availability',
  'tags',
] as const;

const BATCH = 200;

/** Which folder each collection was given, so that renaming it does not make a second one. */
const folderKey = (extId: string, collection: string): string =>
  `provided_dir:${extId}:${collection}`;

type FolderContext = Pick<ProvidedContext, 'deps' | 'deviceId' | 'extId'>;

export const rememberedFolder = (db: Db, key: string): string | undefined => {
  const row = db.all('SELECT value FROM meta WHERE key = ?', [key])[0];
  return row === undefined ? undefined : String(row.value);
};

const builderFor = (c: FolderContext, actor: Principal): OpBuilder =>
  new OpBuilder({
    actor,
    deviceId: c.deviceId,
    groupId: newOpGroupId(c.deps.ids),
    now: c.deps.now(),
    newOpId: () => newOpId(c.deps.ids),
  });

/**
 * The folder called `name` under the extension's own, made if it is not there. Folders belong to
 * the person, so this is done in their name.
 */
function ensureFolder(
  c: ProvidedContext,
  collection: string,
  name: string,
  autoColor = false,
): ExtResult<string> {
  const made = findOrMakeChild(c, c.mountDirectoryId, name, autoColor);
  if (!made.ok) return made;
  c.deps.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [
    folderKey(c.extId, collection),
    made.value,
  ]);
  return made;
}

/** The folder called `name` under `parent` (names match without regard to case), made if missing. */
function findOrMakeChild(
  c: FolderContext & { readonly userId: UserId },
  parent: string | null,
  name: string,
  autoColor: boolean,
): ExtResult<string> {
  const { db } = c.deps;
  const parentId = parent as DirectoryId | null;
  const there = listDirectories(db).find(
    (d) => d.parentId === parentId && d.name.toLowerCase() === name.toLowerCase(),
  );
  let id: string | undefined = there?.id;
  if (id === undefined) {
    const owner: Principal = { type: 'user', id: c.userId };
    const now = c.deps.now();
    const dir = {
      id: newDirectoryId(c.deps.ids),
      parentId,
      name,
      kind: 'normal' as const,
      sortKey: appendSortKey(treeOf(listDirectories(db, true)), parentId),
      hidden: false,
      ownerScope: { type: 'user' as const, id: c.userId },
      revision: 0,
      createdAt: now,
      updatedAt: now,
      // Chosen now and never again: the person may change it, and nothing here will.
      ...(autoColor ? { color: newFolderColor(db) } : {}),
    } satisfies Directory;
    const made = applyOperations(c.deps, owner, [builderFor(c, owner).createDirectory(dir)], {
      origin: 'system',
    });
    if (!made.ok) return err(made.error as ExtError);
    id = String(dir.id);
  }
  return ok(id);
}

const placeDestKey = (extId: string, place: string): string => `place_dest:${extId}:${place}`;
const placeDirKey = (extId: string, place: string): string => `place_dir:${extId}:${place}`;

type PlaceContext = FolderContext & {
  readonly userId: UserId;
  readonly mountDirectoryId: string | null;
};

const liveDir = (db: Db, id: string | undefined): Directory | undefined =>
  id === undefined ? undefined : listDirectories(db).find((d) => d.id === id);

/** What the person chose for a place: a folder, the top level (`null`), or nothing yet. */
export function chosenPlace(db: Db, extId: string, place: string): string | null | undefined {
  const v = rememberedFolder(db, placeDestKey(extId, place));
  if (v === undefined) return undefined;
  if (v === '') return null;
  return liveDir(db, v)?.id; // a folder that is gone counts as no choice
}

/**
 * A place that asks for an automatic colour gets one if its folder has none of its own (a folder
 * made before this existed looks like its parent). One that already has a colour is never touched.
 */
function withColor(c: PlaceContext, def: PlaceDef, dir: Directory): ExtResult<string> {
  if (def.autoColor && dir.color === undefined) {
    const owner: Principal = { type: 'user', id: c.userId };
    const op = builderFor(c, owner).patchDirectory(dir, {
      ...dir,
      color: newFolderColor(c.deps.db),
    });
    if (op !== undefined) {
      const r = applyOperations(c.deps, owner, [op], { origin: 'system' });
      if (!r.ok) return err(r.error as ExtError);
    }
  }
  return ok(dir.id);
}

/** Where the place goes by default: its path inside the extension's own folder, made if missing. */
function defaultPlaceDir(c: PlaceContext, def: PlaceDef): ExtResult<string> {
  const { db } = c.deps;
  const remembered = liveDir(db, rememberedFolder(db, placeDirKey(c.extId, def.id)));
  if (remembered !== undefined) return withColor(c, def, remembered);

  // A folder this extension made for the same name before places existed is taken as it is,
  // moved to where it belongs, so nothing is left at the top level and nothing is made twice.
  const old = liveDir(db, rememberedFolder(db, folderKey(c.extId, def.id)));
  const parentOfLeaf = def.path.length === 1 ? c.mountDirectoryId : undefined;
  if (old !== undefined && parentOfLeaf !== undefined) {
    if (old.parentId !== parentOfLeaf) {
      const owner: Principal = { type: 'user', id: c.userId };
      const tree = treeOf(listDirectories(db, true));
      const moved = applyOperations(
        c.deps,
        owner,
        [
          builderFor(c, owner).moveDirectory(
            old,
            parentOfLeaf as DirectoryId | null,
            appendSortKey(tree, parentOfLeaf as DirectoryId | null),
          ),
        ],
        { origin: 'system' },
      );
      if (!moved.ok) return err(moved.error as ExtError);
    }
    db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [
      placeDirKey(c.extId, def.id),
      old.id,
    ]);
    return withColor(c, def, old);
  }

  let parent: string | null = c.mountDirectoryId;
  for (const [n, name] of def.path.entries()) {
    const made = findOrMakeChild(c, parent, name, def.autoColor && n === def.path.length - 1);
    if (!made.ok) return made;
    parent = made.value;
  }
  if (parent === null) return err(extError('VALIDATION_FAILED', 'A place needs a folder name.'));
  db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [
    placeDirKey(c.extId, def.id),
    parent,
  ]);
  return ok(parent);
}

/** The folder events of this place go to now: the person's choice, or the default. */
export function resolvePlace(c: PlaceContext, def: PlaceDef): ExtResult<string | null> {
  const chosen = chosenPlace(c.deps.db, c.extId, def.id);
  if (chosen !== undefined) return ok(chosen);
  return defaultPlaceDir(c, def);
}

/** Remembers the person's choice: a folder, `null` for the top level, `undefined` for the default. */
export function choosePlace(
  db: Db,
  extId: string,
  place: string,
  dir: string | null | undefined,
): void {
  const key = placeDestKey(extId, place);
  if (dir === undefined) db.run('DELETE FROM meta WHERE key = ?', [key]);
  else db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [key, dir ?? '']);
}

/** Removes a folder made for provided events once nothing at all is left in it. */
function removeIfEmpty(c: FolderContext, owner: Principal, key: string): void {
  const { db } = c.deps;
  const id = rememberedFolder(db, key);
  const dirs = listDirectories(db);
  const dir = dirs.find((d) => d.id === id);
  if (dir !== undefined) {
    const used =
      dirs.some((d) => d.parentId === dir.id) ||
      db.all('SELECT 1 AS x FROM items WHERE directory_id = ? AND deleted_at IS NULL LIMIT 1', [
        dir.id,
      ]).length > 0;
    if (used) return;
    const plan = { directoryIds: [dir.id], itemIds: [] };
    applyOperations(c.deps, owner, [builderFor(c, owner).deleteDirectory(dir, plan)], {
      origin: 'system',
    });
  }
  db.run('DELETE FROM meta WHERE key = ?', [key]);
}

export function removeEmptyProvidedFolders(c: FolderContext, owner: Principal): void {
  const prefix = folderKey(c.extId, '');
  for (const row of c.deps.db.all('SELECT key FROM meta WHERE substr(key, 1, ?) = ?', [
    prefix.length,
    prefix,
  ])) {
    removeIfEmpty(c, owner, String(row.key));
  }
}

/** Removes items and everything that hangs off them, leaving no trace in the log. */
export function purgeItems(db: Db, ids: readonly string[]): void {
  if (ids.length === 0) return;
  db.immediate(() => {
    for (const id of ids) {
      db.run(`DELETE FROM outbox WHERE op_id IN (SELECT op_id FROM oplog WHERE entity_id = ?)`, [
        id,
      ]);
      db.run('DELETE FROM oplog WHERE entity_id = ?', [id]);
      db.run('DELETE FROM recurrence_exceptions WHERE series_id = ?', [id]);
      db.run('DELETE FROM alerts WHERE item_id = ?', [id]);
      db.run('DELETE FROM tracker_links WHERE item_id = ? OR tracker_id = ?', [id, id]);
      db.run('DELETE FROM overlays WHERE item_id = ?', [id]);
      db.run('DELETE FROM items WHERE id = ?', [id]);
    }
  });
}

/** Every provided item of an extension, in the Trash or not. */
export function providedItems(db: Db, extId: string): Item[] {
  return db
    .all('SELECT json FROM items WHERE source_extension_id = ?', [extId])
    .map((r) => parseItem(r.json))
    .filter(isProvided);
}

export function setProvided(
  c: ProvidedContext,
  collection: string,
  events: readonly ProvidedEvent[],
  allowEmpty: boolean,
  folder?: string,
  folderColor?: 'auto',
  bringBack = false,
  place?: string,
): ExtResult<ProvidedResult> {
  const { deps } = c;
  const actor: Principal = { type: 'installation', id: c.extId as never };
  const prefix = externalId(collection, '');
  const existing = new Map(
    providedItems(deps.db, c.extId)
      .filter((it) => it.source.externalId?.startsWith(prefix) === true)
      .map((it) => [it.source.externalId ?? '', it]),
  );

  const wanted = new Map<string, ProvidedEvent>();
  for (const e of events) {
    const key = externalId(collection, e.id);
    if (wanted.has(key)) {
      return err(extError('VALIDATION_FAILED', `Two events have the id "${e.id}".`));
    }
    wanted.set(key, e);
  }

  // Every place an event names has to be one the manifest lists.
  for (const e of events) {
    const name = e.place ?? place;
    if (name !== undefined && !c.places.has(name)) {
      return err(
        extError(
          'VALIDATION_FAILED',
          `"${name}" is not a place. List it in contributes.places in the manifest.`,
        ),
      );
    }
  }

  if (events.length === 0 && !allowEmpty && existing.size > 0) {
    return ok({
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: existing.size,
      keptPrevious: true,
      trashed: 0,
    });
  }

  const saved = rememberedFolder(deps.db, folderKey(c.extId, collection));
  const alive = new Set(listDirectories(deps.db).map((d) => String(d.id)));
  let folderId = listDirectories(deps.db).find((d) => d.id === saved)?.id as string | undefined;
  // An event whose folder is in the Trash (or gone) would be on the calendar with no folder to
  // show it in; it is moved to where its folder is now.
  const orphaned = (it: Item | undefined): boolean =>
    it !== undefined &&
    it.deletedAt === undefined &&
    it.directoryId !== null &&
    !alive.has(String(it.directoryId));
  // Events from before the extension asked for a folder move into it, once.
  const first = saved === undefined;
  if (
    folder !== undefined &&
    folderId === undefined &&
    wanted.size > 0 &&
    (first ||
      [...wanted.keys()].some((key) => !existing.has(key) || orphaned(existing.get(key))) ||
      // Brought back from the Trash into a folder that is gone too.
      (bringBack && [...wanted.keys()].some((key) => existing.get(key)?.deletedAt !== undefined)))
  ) {
    const made = ensureFolder(c, collection, folder, folderColor === 'auto');
    if (!made.ok) return made;
    folderId = made.value;
  }

  const now = deps.now();
  const b = new OpBuilder({
    actor,
    deviceId: c.deviceId,
    groupId: newOpGroupId(deps.ids),
    now,
    newOpId: () => newOpId(deps.ids),
  });
  const ops: Operation[] = [];
  const result = {
    added: 0,
    updated: 0,
    removed: 0,
    unchanged: 0,
    keptPrevious: false,
    trashed: 0,
  };

  // Where each place goes now, worked out once (and made if it does not exist yet).
  const placeDirs = new Map<string, string | null>();
  const dirOf = (name: string | undefined): string | null | undefined => {
    if (name === undefined) return undefined;
    const known = placeDirs.get(name);
    if (known !== undefined || placeDirs.has(name)) return known;
    const def = c.places.get(name);
    if (def === undefined) return undefined;
    const r = resolvePlace(c, def);
    placeDirs.set(name, r.ok ? r.value : c.mountDirectoryId);
    return placeDirs.get(name);
  };

  for (const [key, event] of wanted) {
    const { id: _id, checked, place: eventPlace, ...fields } = event;
    const dest = dirOf(eventPlace ?? place);
    const before = existing.get(key);
    if (before === undefined) {
      ops.push(
        b.createItem({
          tags: [],
          availability: 'free',
          semanticType: 'event',
          ...fields,
          ...(checked === false ? { hidden: true } : {}),
          priority: 2,
          status: 'planned',
          directoryId: dest !== undefined ? dest : (folderId ?? c.mountDirectoryId),
          id: newItemId(deps.ids),
          ownerScope: { type: 'user', id: c.userId },
          createdBy: { type: 'installation', id: c.extId },
          source: { kind: 'extension', extensionId: c.extId, externalId: key },
          managedBy: null,
          syncMode: 'subscription',
          locked: true,
          metadata: {},
          revision: 0,
          createdAt: now,
          updatedAt: now,
        } as unknown as Item),
      );
      result.added++;
      continue;
    }
    let base = before;
    let restored = false;
    let broughtBack = false;
    if (before.deletedAt !== undefined) {
      if (!c.trashedByExtension(before)) {
        // What the person deleted stays deleted, until they ask for it back.
        if (!bringBack) {
          result.unchanged++;
          result.trashed++;
          continue;
        }
        broughtBack = true;
      }
      ops.push(b.restoreItem(before));
      base = { ...before, deletedAt: undefined, revision: before.revision + 1 };
      restored = true;
    }
    const next: Record<string, unknown> = { ...base };
    for (const k of REPLACED) {
      const v = fields[k];
      if (v !== undefined) next[k] = v;
      else if (k === 'description' || k === 'location' || k === 'url' || k === 'recurrence') {
        Reflect.deleteProperty(next, k);
      }
    }
    // Left alone unless the extension says; `hidden` is how an unticked event is stored.
    if (checked === false) next.hidden = true;
    else if (checked === true) Reflect.deleteProperty(next, 'hidden');
    const patch = b.patchItem(base, next as unknown as Item);
    if (patch !== undefined) ops.push(patch);
    // Brought back from the Trash it returns to where its place is now; an event of a place that
    // the person moved by hand stays where they put it.
    const target = dest !== undefined ? dest : folderId;
    const lost = orphaned(base) && (target ?? c.mountDirectoryId) !== base.directoryId;
    const home = lost
      ? true
      : broughtBack
        ? target !== undefined && (base.directoryId as string | null) !== target
        : dest === undefined &&
          first &&
          folderId !== undefined &&
          base.directoryId === c.mountDirectoryId;
    if (home) {
      const revision = base.revision + (patch === undefined ? 0 : 1);
      ops.push(
        b.moveItem(
          { ...(next as unknown as Item), revision },
          (target ?? c.mountDirectoryId) as DirectoryId | null,
        ),
      );
    }
    if (patch !== undefined || restored) result.updated++;
    else result.unchanged++;
  }

  // What is no longer in the set is gone for good: it was never the person's to keep.
  const gone = [...existing].filter(([key]) => !wanted.has(key)).map(([, it]) => it);
  for (const it of gone) if (it.deletedAt === undefined) ops.push(b.deleteItem(it));
  result.removed = gone.length;

  for (let at = 0; at < ops.length; at += BATCH) {
    const group = newOpGroupId(deps.ids);
    const part = ops.slice(at, at + BATCH).map((o) => ({ ...o, groupId: group }));
    const r = applyOperations(deps, actor, part, {
      origin: 'extension',
      authorize: (db) =>
        c.allowed(db) ? undefined : domainError('ACL_DENIED', 'This extension may not do that.'),
    });
    if (!r.ok) return err(r.error as ExtError);
  }
  purgeItems(
    deps.db,
    gone.map((it) => it.id),
  );
  if (wanted.size === 0) {
    removeIfEmpty(c, { type: 'user', id: c.userId }, folderKey(c.extId, collection));
  }
  deps.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [
    providedAtKey(c.extId),
    now,
  ]);
  return ok(result);
}
