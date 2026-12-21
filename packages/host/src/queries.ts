/** Read side: the window query (hot path), item lookups, search and trash listing. */
import {
  evaluate,
  expand,
  folderColors,
  parseQuery,
  pickAutoColor,
  periodOverlaps,
  toFilterSpec,
  treeOf,
  descendants,
  type Directory,
  type DirectoryId,
  type FilterSpec,
  type IanaZone,
  type Instant,
  type Item,
  type Occurrence,
  type QueryContext,
  type RecurrenceException,
} from '@synqroy/core';
import type { Db, SqlValue } from './db.js';
import { parseDirectory, parseItem } from './store.js';

export interface WindowQuery {
  /** Leave out what the person unchecked. */
  readonly visibleOnly?: boolean | undefined;
  readonly start: Instant;
  readonly end: Instant;
  readonly viewerZone: IanaZone;
  /** Checked directories (descendants are included). `null` = everything, including loose items. */
  readonly directoryIds: readonly string[] | null;
  /**
   * The ids are the whole answer: subfolders count only if listed, and items in no folder are
   * kept unless the list is empty. This is what the app's checkboxes mean.
   */
  readonly exactDirectories?: boolean | undefined;
  /** A search-language query narrowing the result. */
  readonly query?: string | undefined;
  readonly weekStart?: number;
}

export interface WindowEntry {
  readonly item: Item;
  /** For occurrences of a series: the series id and the occurrence's original start. */
  readonly series?: {
    readonly seriesId: string;
    readonly recurrenceId: string;
    readonly isException: boolean;
  };
}

export interface WindowResult {
  readonly entries: WindowEntry[];
  readonly truncated: boolean;
}

export function listDirectories(db: Db, includeDeleted = false): Directory[] {
  const rows = db.all(
    includeDeleted
      ? 'SELECT json FROM directories ORDER BY sort_key, name'
      : 'SELECT json FROM directories WHERE deleted_at IS NULL ORDER BY sort_key, name',
  );
  return rows.map((r) => parseDirectory(r.json));
}

/** Every colour the calendar shows: each folder's own or inherited one, and any an item has set. */
export function colorsInUse(db: Db): string[] {
  const items = db
    .all(
      `SELECT DISTINCT json_extract(json, '$.color') AS color FROM items
       WHERE deleted_at IS NULL AND json_extract(json, '$.color') IS NOT NULL`,
    )
    .map((r) => String(r.color));
  return [...folderColors(listDirectories(db)), ...items];
}

/** The colour for a folder that is being made: far from everything in `colorsInUse`. */
export const newFolderColor = (db: Db): string => pickAutoColor(colorsInUse(db));

export function getItem(db: Db, id: string): Item | undefined {
  const r = db.get('SELECT json FROM items WHERE id = ?', [id]);
  return r === undefined ? undefined : parseItem(r.json);
}

export function exceptionsFor(
  db: Db,
  seriesIds: readonly string[],
): Map<string, RecurrenceException[]> {
  const out = new Map<string, RecurrenceException[]>();
  for (let i = 0; i < seriesIds.length; i += 500) {
    const chunk = seriesIds.slice(i, i + 500);
    const rows = db.all(
      `SELECT json FROM recurrence_exceptions WHERE series_id IN (${chunk.map(() => '?').join(',')})`,
      chunk,
    );
    for (const r of rows) {
      const e = JSON.parse(String(r.json)) as RecurrenceException;
      const list = out.get(e.seriesId) ?? [];
      list.push(e);
      out.set(e.seriesId, list);
    }
  }
  return out;
}

/** The checked directories plus all their live descendants, as a set of ids. */
export function selectionClosure(
  dirs: readonly Directory[],
  checked: readonly string[],
): Set<string> {
  const tree = treeOf(dirs);
  const out = new Set<string>();
  for (const id of checked) {
    out.add(id);
    for (const d of descendants(tree, id as DirectoryId)) out.add(d);
  }
  return out;
}

const inList = (n: number) => Array.from({ length: n }, () => '?').join(',');

export function queryWindow(db: Db, q: WindowQuery, nowIso: Instant): WindowResult {
  const dirs = listDirectories(db);
  const exact = q.exactDirectories === true;
  const closure =
    q.directoryIds === null
      ? null
      : exact
        ? new Set(q.directoryIds)
        : selectionClosure(dirs, q.directoryIds);
  const startMs = Date.parse(q.start);
  const endMs = Date.parse(q.end);

  const rows: Item[] = [];
  const dirFilter = (alias = '') => {
    if (closure === null) return { sql: '', params: [] as SqlValue[] };
    const ids = [...closure];
    const listed = `${alias}directory_id IN (${inList(ids.length)})`;
    return {
      sql: exact ? ` AND (${alias}directory_id IS NULL OR ${listed})` : ` AND ${listed}`,
      params: ids as SqlValue[],
    };
  };
  const df = dirFilter();
  if (closure !== null && closure.size === 0) return { entries: [], truncated: false };

  // 1. non-recurring timed items (half-open overlap; a moment counts when start ≤ t < end)
  for (const r of db.all(
    `SELECT json FROM items WHERE deleted_at IS NULL AND recurring = 0 AND shape IN ('moment','interval')
       AND start_ms < ? AND (end_ms > ? OR (end_ms = start_ms AND start_ms >= ?))${df.sql}`,
    [endMs, startMs, startMs, ...df.params],
  ))
    rows.push(parseItem(r.json));

  // 2. calendar periods, compared as dates in the viewer's zone
  for (const r of db.all(
    `SELECT json FROM items WHERE deleted_at IS NULL AND recurring = 0 AND shape = 'calendar_period'${df.sql}`,
    df.params,
  )) {
    const item = parseItem(r.json);
    if (item.temporal.shape !== 'calendar_period') continue;
    if (
      periodOverlaps(
        { start: q.start, end: q.end },
        { startDate: item.temporal.startDate, endDate: item.temporal.endDate },
        q.viewerZone,
      )
    )
      rows.push(item);
  }

  const entries: WindowEntry[] = rows.map((item) => ({ item }));

  // 3. recurring series whose [start, until) can reach the window
  let truncated = false;
  const seriesRows = db.all(
    `SELECT json FROM items WHERE deleted_at IS NULL AND recurring = 1
       AND (series_until_ms IS NULL OR series_until_ms >= ?)
       AND (start_ms IS NULL OR start_ms < ?)${df.sql}`,
    [startMs, endMs, ...df.params],
  );
  const series = seriesRows.map((r) => parseItem(r.json));
  const exc = exceptionsFor(
    db,
    series.map((s) => s.id),
  );
  for (const s of series) {
    const res = expand(
      s,
      exc.get(s.id) ?? [],
      { start: q.start, end: q.end },
      { viewerZone: q.viewerZone },
    );
    if (!res.ok) continue;
    truncated ||= res.value.truncated;
    for (const o of res.value.occurrences) entries.push(occurrenceEntry(o));
  }

  // 4. filter
  let out = q.visibleOnly === true ? entries.filter((e) => e.item.hidden !== true) : entries;
  if (q.query !== undefined && q.query.trim() !== '') {
    const spec = specFor(q.query, q.viewerZone, nowIso, dirs, q.weekStart ?? 1);
    if (spec !== null) out = out.filter((e) => evaluate(e.item, spec, {}));
  }
  out.sort(
    (a, b) =>
      sortKey(a.item).localeCompare(sortKey(b.item)) || a.item.title.localeCompare(b.item.title),
  );
  return { entries: out, truncated };
}

const sortKey = (i: Item): string =>
  i.temporal.shape === 'calendar_period'
    ? `${i.temporal.startDate}T00`
    : i.temporal.shape === 'moment'
      ? i.temporal.at
      : i.temporal.start;

function occurrenceEntry(o: Occurrence): WindowEntry {
  return {
    item: o.item,
    series: {
      seriesId: o.seriesId,
      recurrenceId: String(o.recurrenceId),
      isException: o.isException,
    },
  };
}

export function specFor(
  text: string,
  zone: IanaZone,
  now: Instant,
  dirs: readonly Directory[],
  weekStart: number,
): FilterSpec | null {
  const ast = parseQuery(text);
  if (!ast.ok) return null;
  const ctx: QueryContext = {
    clock: { now: () => now, zone: () => zone },
    weekStart,
    tree: treeOf(dirs),
  };
  return toFilterSpec(ast.value, ctx);
}

// ---- search ------------------------------------------------------------------------------------------

export interface SearchHit {
  readonly item: Item;
  readonly snippet?: string;
}

/** Extracts quoted phrases and bare words usable as FTS terms; operators and `field:` tokens are excluded. */
export function ftsTerms(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = m[1] ?? m[2] ?? '';
    if (m[1] !== undefined) out.push(`"${t.replace(/"/g, '')}"`);
    else if (!/^(AND|OR|NOT|-|\(|\))/i.test(t) && !t.includes(':') && /[\p{L}\p{N}]/u.test(t)) {
      out.push(`"${t.replace(/[^\p{L}\p{N}_]/gu, '')}"*`);
    }
  }
  return out.filter((t) => t !== '""*');
}

export function search(
  db: Db,
  text: string,
  opts: { zone: IanaZone; now: Instant; limit: number; weekStart?: number },
): SearchHit[] {
  const dirs = listDirectories(db);
  const spec = specFor(text, opts.zone, opts.now, dirs, opts.weekStart ?? 1);
  const terms = ftsTerms(text);
  // Only parse as many rows as could be returned: a structured filter may reject some, plain
  // text cannot. Snippets are computed afterwards for the final hits only (they are costly).
  const fetchLimit = spec === null ? opts.limit : opts.limit * 4;
  let rows: { json: unknown; snippet?: unknown }[];
  if (terms.length > 0) {
    const match = terms.join(' ');
    rows = db.all(
      `SELECT i.json AS json, i.seq AS seq
       FROM items_fts f JOIN items i ON i.seq = f.rowid
       WHERE items_fts MATCH ? AND i.deleted_at IS NULL ORDER BY rank LIMIT ?`,
      [match, fetchLimit],
    );
  } else {
    rows = db.all(
      'SELECT json, seq FROM items WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?',
      [fetchLimit],
    );
  }
  const hits: SearchHit[] = [];
  const hitSeq: number[] = [];
  for (const r of rows) {
    const item = parseItem(r.json);
    if (spec !== null && !evaluate(item, spec, {})) continue;
    hits.push({ item });
    hitSeq.push((r as { seq?: number }).seq ?? -1);
    if (hits.length >= opts.limit) break;
  }
  if (terms.length > 0 && hits.length > 0) {
    const snippets = db.all(
      `SELECT rowid AS seq, snippet(items_fts, -1, '[', ']', '…', 12) AS snippet
       FROM items_fts WHERE items_fts MATCH ? AND rowid IN (${hitSeq.map(() => '?').join(',')})`,
      [terms.join(' '), ...hitSeq],
    );
    const bySeq = new Map(snippets.map((r) => [Number(r.seq), r.snippet]));
    for (let i = 0; i < hits.length; i++) {
      const snip = bySeq.get(hitSeq[i] ?? -1);
      const hit = hits[i];
      if (typeof snip === 'string' && hit !== undefined)
        hits[i] = { item: hit.item, snippet: snip };
    }
  }
  return hits;
}

// ---- trash ---------------------------------------------------------------------------------------------

export function trashed(db: Db): { directories: Directory[]; items: Item[] } {
  return {
    directories: db
      .all('SELECT json FROM directories WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC')
      .map((r) => parseDirectory(r.json)),
    items: db
      .all(
        'SELECT json FROM items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 2000',
      )
      .map((r) => parseItem(r.json)),
  };
}
