/**
 * The calendar's half of the Gmail tab: what has been read, what was found, what waits for a yes,
 * and what went into the calendar. Nothing here touches the network and nothing keeps the words of
 * an email: only the event that was found, where it came from, and a link back to the message.
 *
 * Every event has a key (the invite's own id, or its name and day), so that the same thing read
 * twice, in a reminder or a reply, is one event and not two.
 */
import {
  dateInZone,
  findDuplicate,
  normalizeCandidate,
  parseCaptureAnswer,
  type CaptureCandidate,
  type CaptureDraft,
  type IanaZone,
  type Instant,
  type Item,
} from '@synqroy/core';
import { getItem, listDirectories } from '@synqroy/host/queries';
import type { Structured } from '../control/gmailMime.js';
import type { IpcResult } from '../ipc/define.js';
import { whenText } from './assistantTime.js';
import { sameDay } from './captureData.js';
import type { DataService } from './service.js';

const LANDING_NAME = 'Gmail';
/** Messages remembered as read; older ones fall off, since mail that old is never fetched again. */
const SEEN_LIMIT = 20_000;

const done = (value: unknown): IpcResult<unknown> => ({ ok: true, value });
const refuse = (message: string): IpcResult<unknown> => ({
  ok: false,
  error: { code: 'VALIDATION_FAILED', message },
});

export const CATEGORIES = ['primary', 'updates', 'forums', 'social', 'promotions'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface GmailConfig {
  enabled: boolean;
  account: string;
  lastSync: string;
  lastError: string;
  /** Which of Gmail's tabs are read. */
  categories: Record<Category, boolean>;
  /** What kinds of mail are read. */
  read: { invites: boolean; bookings: boolean; ai: boolean };
  /** What is shown to the person before it goes in the calendar. */
  approval: 'ai' | 'all' | 'none';
  /** Senders, or whole domains, that are never read. */
  blocked: string[];
  /** How many days of older mail are read the first time. */
  backDays: 0 | 7 | 30;
  /** Where in the mailbox the last check stopped. */
  historyId: string;
}

const DEFAULTS: GmailConfig = {
  enabled: false,
  account: '',
  lastSync: '',
  lastError: '',
  categories: { primary: true, updates: true, forums: false, social: false, promotions: false },
  read: { invites: true, bookings: true, ai: true },
  approval: 'ai',
  blocked: [],
  backDays: 7,
  historyId: '',
};

export interface Suggestion {
  key: string;
  title: string;
  when: string;
  from: string;
  subject: string;
  source: 'invite' | 'markup' | 'ai';
  notes: string[];
  /** A link to the message in Gmail. */
  link: string;
}

interface Stored extends Suggestion {
  draft: CaptureDraft;
}

export interface ApplyResult {
  added: number;
  queued: number;
  removed: number;
  updated: number;
}

interface Context {
  zone: IanaZone;
  locale: string;
  now: Instant;
}

interface ApplyArgs {
  mail: { id: string; threadId: string; from: string; subject: string };
  structured: readonly Structured[];
  /** The AI's answer, as the server returned it. */
  answer?: unknown;
  context: Context;
}

interface Row {
  key: string;
  message_id: string;
  status: 'pending' | 'added' | 'dismissed';
  item_id: string | null;
  json: string;
}

function meta(svc: DataService, key: string): string | undefined {
  const v = svc.db.get('SELECT value FROM gcal_meta WHERE key = ?', [key])?.value;
  return typeof v === 'string' ? v : undefined;
}
function setMeta(svc: DataService, key: string, value: string | undefined): void {
  if (value === undefined) svc.db.run('DELETE FROM gcal_meta WHERE key = ?', [key]);
  else svc.db.run('INSERT OR REPLACE INTO gcal_meta(key, value) VALUES (?, ?)', [key, value]);
}

export function readConfig(svc: DataService): GmailConfig {
  const raw = meta(svc, 'gmail.config');
  if (raw === undefined) return structuredClone(DEFAULTS);
  try {
    const got = JSON.parse(raw) as Partial<GmailConfig>;
    return {
      ...structuredClone(DEFAULTS),
      ...got,
      categories: { ...DEFAULTS.categories, ...got.categories },
      read: { ...DEFAULTS.read, ...got.read },
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

const isFlags = (v: unknown, keys: readonly string[]): v is Record<string, boolean> =>
  typeof v === 'object' &&
  v !== null &&
  Object.entries(v).every(([k, x]) => keys.includes(k) && typeof x === 'boolean');

function writeConfig(svc: DataService, patch: Record<string, unknown>): GmailConfig | string {
  const next = readConfig(svc);
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'enabled':
        if (typeof value !== 'boolean') return 'enabled must be true or false.';
        next.enabled = value;
        break;
      case 'categories':
        if (!isFlags(value, CATEGORIES)) return 'categories must say yes or no for each tab.';
        next.categories = { ...next.categories, ...value };
        break;
      case 'read':
        if (!isFlags(value, ['invites', 'bookings', 'ai'])) {
          return 'read must say yes or no for each kind of mail.';
        }
        next.read = { ...next.read, ...value };
        break;
      case 'approval':
        if (value !== 'ai' && value !== 'all' && value !== 'none') {
          return 'approval must be ai, all or none.';
        }
        next.approval = value;
        break;
      case 'blocked':
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
          return 'blocked must be a list of addresses.';
        }
        next.blocked = [
          ...new Set(
            (value as string[])
              .map((v) => v.trim().toLowerCase().replace(/^@/, ''))
              .filter((v) => v !== '' && v.length <= 200),
          ),
        ].slice(0, 500);
        break;
      case 'backDays':
        if (value !== 0 && value !== 7 && value !== 30) return 'backDays must be 0, 7 or 30.';
        next.backDays = value;
        break;
      case 'account':
      case 'lastSync':
      case 'lastError':
      case 'historyId':
        if (typeof value !== 'string') return `${key} must be text.`;
        next[key] = value;
        break;
      default:
        return `Unknown setting ${key}.`;
    }
  }
  setMeta(svc, 'gmail.config', JSON.stringify(next));
  return next;
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

/** The day an entry happens, for the name that tells it apart from the same words another day. */
function dayOf(draft: CaptureDraft, zone: IanaZone): string {
  const t = draft.temporal;
  return t.shape === 'calendar_period'
    ? t.startDate
    : dateInZone(t.shape === 'moment' ? t.at : t.start, zone);
}

/** The folder where what was found goes; the one called Gmail if there already is one. */
function landingFolder(svc: DataService): string | null {
  const dirs = listDirectories(svc.db, false);
  const known = meta(svc, 'gmail.landing');
  if (known !== undefined && dirs.some((d) => d.id === known)) return known;
  const same = dirs.find((d) => d.parentId === null && d.name.toLowerCase() === 'gmail');
  if (same !== undefined) {
    setMeta(svc, 'gmail.landing', same.id);
    return same.id;
  }
  const made = svc.directoriesCreate({ parentId: null, name: LANDING_NAME });
  if (!made.ok) return null;
  setMeta(svc, 'gmail.landing', made.value.id);
  return made.value.id;
}

const link = (threadId: string): string => `https://mail.google.com/mail/u/0/#all/${threadId}`;

function entry(svc: DataService, key: string): Row | undefined {
  return svc.db.get(
    'SELECT key, message_id, status, item_id, json FROM gmail_entries WHERE key = ?',
    [key],
  ) as Row | undefined;
}

function put(
  svc: DataService,
  now: string,
  row: { key: string; messageId: string; status: Row['status']; itemId?: string; json?: string },
): void {
  svc.db.run(
    `INSERT OR REPLACE INTO gmail_entries(key, message_id, status, item_id, json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [row.key, row.messageId, row.status, row.itemId ?? null, row.json ?? '', now],
  );
}

/** Adds an event to the calendar, in the Gmail folder, with a link back to the message. */
function create(svc: DataService, stored: Stored, key: string): Item | undefined {
  const folder = landingFolder(svc);
  const note = `From email: ${stored.from} — ${stored.subject}`.slice(0, 300);
  const description =
    stored.draft.description === undefined || stored.draft.description === ''
      ? note
      : `${stored.draft.description}\n\n${note}`;
  const made = svc.itemsCreateFrom({
    draft: {
      ...stored.draft,
      description: description.slice(0, 2000),
      url: stored.draft.url ?? stored.link,
      directoryId: folder,
    },
    source: { kind: 'import', externalId: `gmail:${key}` },
  });
  return made.ok ? made.value : undefined;
}

interface Found {
  key: string;
  source: Stored['source'];
  cancel: boolean;
  candidate: CaptureCandidate;
}

function apply(svc: DataService, a: ApplyArgs): ApplyResult {
  const config = readConfig(svc);
  const result: ApplyResult = { added: 0, queued: 0, removed: 0, updated: 0 };
  const now = new Date(a.context.now).toISOString();

  const found: Found[] = [];
  const parse = (c: unknown): CaptureCandidate | undefined =>
    parseCaptureAnswer({ candidates: [c] })?.candidates[0];
  for (const s of a.structured) {
    if (s.source === 'invite' && !config.read.invites) continue;
    if (s.source === 'markup' && !config.read.bookings) continue;
    const candidate = parse(s.candidate);
    if (candidate !== undefined) {
      found.push({ key: s.key, source: s.source, cancel: s.cancel, candidate });
    }
  }
  // The AI is asked only when the message has nothing it already states.
  if (found.length === 0 && config.read.ai && a.answer !== undefined) {
    for (const candidate of parseCaptureAnswer(a.answer)?.candidates ?? []) {
      found.push({ key: '', source: 'ai', cancel: false, candidate });
    }
  }

  for (const f of found) {
    const made = normalizeCandidate(f.candidate, a.context);
    const stub = entry(svc, f.key);
    if (f.cancel) {
      if (stub === undefined) continue;
      if (stub.status === 'added' && stub.item_id !== null) {
        const item = getItem(svc.db, stub.item_id);
        if (item !== undefined && item.deletedAt === undefined && item.locked !== true) {
          svc.itemsDelete({ ids: [stub.item_id] });
        }
        result.removed++;
      } else if (stub.status === 'pending') result.removed++;
      put(svc, now, { key: f.key, messageId: a.mail.id, status: 'dismissed' });
      continue;
    }
    if (!made.ok) continue;
    const draft = made.draft;
    const key = f.key === '' ? `ai:${slug(draft.title)}:${dayOf(draft, a.context.zone)}` : f.key;
    const stored: Stored = {
      key,
      title: draft.title,
      when: whenText(draft.temporal, a.context.zone),
      from: a.mail.from.slice(0, 200),
      subject: a.mail.subject.slice(0, 300),
      source: f.source,
      notes: [...made.notes].slice(0, 6),
      link: link(a.mail.threadId),
      draft,
    };
    const known = key === f.key ? stub : entry(svc, key);
    if (known !== undefined) {
      if (known.status === 'pending') {
        put(svc, now, {
          key,
          messageId: a.mail.id,
          status: 'pending',
          json: JSON.stringify(stored),
        });
      } else if (known.status === 'added' && known.item_id !== null && f.source !== 'ai') {
        // The same invite again, changed: the event follows it.
        const item = getItem(svc.db, known.item_id);
        if (
          item !== undefined &&
          item.deletedAt === undefined &&
          item.locked !== true &&
          JSON.stringify(item.temporal) !== JSON.stringify(draft.temporal)
        ) {
          const out = svc.itemsUpdate({
            id: item.id,
            changes: {
              title: draft.title,
              temporal: draft.temporal,
              ...(draft.location === undefined ? {} : { location: draft.location }),
            },
          });
          if (out.ok) result.updated++;
        }
      }
      continue;
    }
    // The person already has it, from this or another source: nothing to add.
    const twin = findDuplicate(
      draft,
      sameDay(svc, draft, a.context.zone, a.context.now),
      a.context.zone,
    );
    if (twin !== undefined) {
      put(svc, now, { key, messageId: a.mail.id, status: 'dismissed', itemId: twin.id });
      continue;
    }
    const ask = config.approval === 'all' || (config.approval === 'ai' && f.source === 'ai');
    if (ask) {
      put(svc, now, { key, messageId: a.mail.id, status: 'pending', json: JSON.stringify(stored) });
      result.queued++;
      continue;
    }
    const item = create(svc, stored, key);
    if (item === undefined) continue;
    put(svc, now, { key, messageId: a.mail.id, status: 'added', itemId: item.id });
    result.added++;
  }
  markSeen(svc, a.mail.id, now);
  return result;
}

function markSeen(svc: DataService, id: string, now: string): void {
  svc.db.run('INSERT OR REPLACE INTO gmail_seen(message_id, seen_at) VALUES (?, ?)', [id, now]);
  const n = svc.db.get('SELECT COUNT(*) AS n FROM gmail_seen')?.n;
  if (typeof n === 'number' && n > SEEN_LIMIT) {
    svc.db.run(
      'DELETE FROM gmail_seen WHERE message_id IN (SELECT message_id FROM gmail_seen ORDER BY seen_at LIMIT ?)',
      [n - SEEN_LIMIT + 1000],
    );
  }
}

function suggestions(svc: DataService): Suggestion[] {
  const rows = svc.db.all(
    "SELECT json FROM gmail_entries WHERE status = 'pending' ORDER BY created_at, key",
  );
  const out: Suggestion[] = [];
  for (const r of rows) {
    try {
      const s = JSON.parse(String(r.json)) as Stored;
      out.push({
        key: s.key,
        title: s.title,
        when: s.when,
        from: s.from,
        subject: s.subject,
        source: s.source,
        notes: s.notes,
        link: s.link,
      });
    } catch {
      /* an entry that cannot be read is skipped */
    }
  }
  return out;
}

function pendingRows(svc: DataService, keys: readonly string[] | undefined): Row[] {
  const rows = svc.db.all(
    "SELECT key, message_id, status, item_id, json FROM gmail_entries WHERE status = 'pending'",
  ) as unknown as Row[];
  return keys === undefined ? rows : rows.filter((r) => keys.includes(r.key));
}

function accept(svc: DataService, keys: readonly string[] | undefined): { added: number } {
  const now = new Date().toISOString();
  let added = 0;
  for (const row of pendingRows(svc, keys)) {
    try {
      const stored = JSON.parse(row.json) as Stored;
      const item = create(svc, stored, row.key);
      if (item === undefined) continue;
      put(svc, now, { key: row.key, messageId: row.message_id, status: 'added', itemId: item.id });
      added++;
    } catch {
      /* skipped */
    }
  }
  return { added };
}

function dismiss(svc: DataService, keys: readonly string[] | undefined): { dismissed: number } {
  const now = new Date().toISOString();
  const rows = pendingRows(svc, keys);
  // Kept as turned down, so that the same message is not offered again.
  for (const row of rows)
    put(svc, now, { key: row.key, messageId: row.message_id, status: 'dismissed' });
  return { dismissed: rows.length };
}

/** The operations the main process may ask for. */
export function gmailOp(svc: DataService, op: string, args: unknown): IpcResult<unknown> {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (op) {
    case 'config':
      return done(readConfig(svc));
    case 'setConfig': {
      const out = writeConfig(svc, (a.patch ?? {}) as Record<string, unknown>);
      return typeof out === 'string' ? refuse(out) : done(out);
    }
    case 'counts': {
      const n = (status: string): number =>
        Number(
          svc.db.get('SELECT COUNT(*) AS n FROM gmail_entries WHERE status = ?', [status])?.n ?? 0,
        );
      return done({ added: n('added'), waiting: n('pending') });
    }
    case 'unseen': {
      const ids = (a.ids as string[] | undefined) ?? [];
      const seen = new Set(
        ids.flatMap((id) =>
          svc.db.get('SELECT 1 AS x FROM gmail_seen WHERE message_id = ?', [id]) === undefined
            ? []
            : [id],
        ),
      );
      return done(ids.filter((id) => !seen.has(id)));
    }
    case 'markSeen':
      markSeen(svc, String(a.id), new Date().toISOString());
      return done({});
    case 'apply':
      return done(apply(svc, a as unknown as ApplyArgs));
    case 'suggestions':
      return done(suggestions(svc));
    case 'accept':
      return done(accept(svc, a.keys as string[] | undefined));
    case 'dismiss':
      return done(dismiss(svc, a.keys as string[] | undefined));
    case 'reset':
      svc.db.run('DELETE FROM gmail_entries');
      svc.db.run('DELETE FROM gmail_seen');
      setMeta(svc, 'gmail.landing', undefined);
      return done({});
    default:
      return { ok: false, error: { code: 'IPC_FORBIDDEN', message: 'Unknown operation.' } };
  }
}
