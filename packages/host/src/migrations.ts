/**
 * Forward-only migrations (prompt 04 §4.5). Each entry runs once, in one transaction, after the
 * caller has taken a snapshot. Entities are stored as validated JSON plus the columns we filter
 * and sort by; the JSON is the source of truth and is parsed with the core schemas on read.
 */
import type { Db } from './db.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, json TEXT NOT NULL);

CREATE TABLE directories (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES directories(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  hidden INTEGER NOT NULL,
  deleted_at TEXT,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX directories_parent ON directories(parent_id);

CREATE TABLE items (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  directory_id TEXT REFERENCES directories(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  semantic_type TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL,
  shape TEXT NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  start_zone TEXT,
  end_zone TEXT,
  start_date TEXT,
  end_date TEXT,
  recurring INTEGER NOT NULL DEFAULT 0,
  series_until_ms INTEGER,
  managed_by TEXT,
  source_extension_id TEXT,
  source_external_id TEXT,
  deleted_at TEXT,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX items_deleted_start ON items(deleted_at, start_ms);
CREATE INDEX items_deleted_end ON items(deleted_at, end_ms);
CREATE INDEX items_deleted_dates ON items(deleted_at, start_date, end_date);
CREATE INDEX items_directory ON items(directory_id);
CREATE INDEX items_managed_by ON items(managed_by);
CREATE UNIQUE INDEX items_source ON items(source_extension_id, source_external_id)
  WHERE source_extension_id IS NOT NULL AND source_external_id IS NOT NULL;
CREATE INDEX items_type_status ON items(semantic_type, status);
CREATE INDEX items_updated ON items(updated_at);

CREATE VIRTUAL TABLE items_fts USING fts5(
  title, description, location, tags,
  content='items', content_rowid='seq', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, description, location, tags)
  VALUES (new.seq, new.title, new.description, new.location, new.tags);
END;
CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, description, location, tags)
  VALUES ('delete', old.seq, old.title, old.description, old.location, old.tags);
END;
CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, description, location, tags)
  VALUES ('delete', old.seq, old.title, old.description, old.location, old.tags);
  INSERT INTO items_fts(rowid, title, description, location, tags)
  VALUES (new.seq, new.title, new.description, new.location, new.tags);
END;

CREATE TABLE recurrence_exceptions (
  series_id TEXT NOT NULL REFERENCES items(id),
  recurrence_id TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (series_id, recurrence_id)
);
CREATE TABLE alerts (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX alerts_item ON alerts(item_id);
CREATE TABLE tracker_links (
  tracker_id TEXT NOT NULL, item_id TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (tracker_id, item_id)
);
CREATE INDEX tracker_links_item ON tracker_links(item_id);
CREATE TABLE overlays (
  user_id TEXT NOT NULL, item_id TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (user_id, item_id)
);
CREATE TABLE grants (id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE saved_views (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE virtual_folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);

CREATE TABLE oplog (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  op_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'done'
);
CREATE INDEX oplog_group ON oplog(group_id);
CREATE INDEX oplog_entity ON oplog(entity_type, entity_id);
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT
);
CREATE TABLE fired_alerts (
  dedupe_key TEXT PRIMARY KEY, fired_at TEXT NOT NULL, device_id TEXT NOT NULL,
  item_id TEXT, title TEXT, fire_at TEXT, missed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, allowed INTEGER NOT NULL
);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, sha256 TEXT NOT NULL,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, added_at TEXT NOT NULL
);
CREATE INDEX attachments_item ON attachments(item_id);
CREATE INDEX attachments_sha ON attachments(sha256);
INSERT INTO meta(key, value) VALUES ('acl_version', '0'), ('seq', '0');
`,
  },
  {
    version: 2,
    name: 'extensions',
    sql: `
CREATE TABLE installations (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  status TEXT NOT NULL,
  dev INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  approved TEXT NOT NULL,
  manage_own_items INTEGER NOT NULL DEFAULT 1,
  approved_origins TEXT NOT NULL DEFAULT '[]',
  manifest TEXT NOT NULL,
  mount_directory_id TEXT,
  crashes TEXT NOT NULL DEFAULT '[]',
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE extension_kv (
  ext_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  json TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (ext_id, scope, key)
);
CREATE TABLE extension_secrets (
  ext_id TEXT NOT NULL, key TEXT NOT NULL, blob BLOB NOT NULL,
  PRIMARY KEY (ext_id, key)
);
CREATE TABLE ext_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, ext_id TEXT NOT NULL, method TEXT NOT NULL,
  outcome TEXT NOT NULL, code TEXT, detail TEXT
);
CREATE INDEX ext_audit_ext ON ext_audit(ext_id, seq);
CREATE TABLE ext_jobs (
  ext_id TEXT NOT NULL, id TEXT NOT NULL, spec TEXT NOT NULL,
  next_run_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER,
  PRIMARY KEY (ext_id, id)
);
CREATE TABLE ext_connections (
  ext_id TEXT NOT NULL, provider TEXT NOT NULL, account TEXT, scopes TEXT NOT NULL,
  expires_at INTEGER, token_blob BLOB,
  PRIMARY KEY (ext_id, provider)
);
`,
  },
  {
    version: 3,
    name: 'sync',
    sql: `
ALTER TABLE outbox ADD COLUMN op_json TEXT;
CREATE TABLE sync_conflicts (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, key TEXT NOT NULL, field TEXT NOT NULL,
  kept TEXT NOT NULL, lost TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE sync_problems (
  op_id TEXT PRIMARY KEY, kind TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
  code TEXT NOT NULL, message TEXT NOT NULL, at TEXT NOT NULL
);
`,
  },
  {
    version: 4,
    name: 'google-calendar',
    sql: `
CREATE TABLE gcal_links (
  item_id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  google_id TEXT NOT NULL,
  etag TEXT,
  revision INTEGER NOT NULL,
  hash TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
CREATE UNIQUE INDEX gcal_links_google ON gcal_links(calendar_id, google_id);
CREATE TABLE gcal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`,
  },
  {
    version: 5,
    name: 'gmail',
    sql: `
-- What was found in mail: waiting for the person, added to the calendar, or turned down.
CREATE TABLE gmail_entries (
  key TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  item_id TEXT,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX gmail_entries_status ON gmail_entries(status);
-- Messages already read, so that none is read twice.
CREATE TABLE gmail_seen (message_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
`,
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export function schemaVersion(db: Db): number {
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
  );
  const row = db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM _migrations');
  return row?.v ?? 0;
}

export function pendingMigrations(db: Db): Migration[] {
  const current = schemaVersion(db);
  return MIGRATIONS.filter((m) => m.version > current);
}

/** Applies pending migrations in order, each in its own transaction. Returns the applied versions. */
export function migrate(db: Db, now: () => string): number[] {
  const applied: number[] = [];
  for (const m of pendingMigrations(db)) {
    db.immediate(() => {
      db.exec(m.sql);
      db.run('INSERT INTO _migrations(version, name, applied_at) VALUES (?, ?, ?)', [
        m.version,
        m.name,
        now(),
      ]);
    });
    applied.push(m.version);
  }
  return applied;
}
