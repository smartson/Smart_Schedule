import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, area TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL,
  record_mode TEXT NOT NULL CHECK (record_mode IN ('A','B'))
);

CREATE TABLE IF NOT EXISTS attribute_defs (
  key TEXT PRIMARY KEY, label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('enum','bool','number')),
  compare TEXT NOT NULL CHECK (compare IN ('eq','gte','lte','has')),
  allowed TEXT, unit TEXT, requirable INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id),
  type TEXT NOT NULL, name TEXT NOT NULL,
  exclusive INTEGER NOT NULL DEFAULT 1,
  attributes TEXT NOT NULL DEFAULT '{}',
  calendar_version INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS calendar_templates (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL REFERENCES resources(id),
  weekdays TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL,
  slot_minutes INTEGER NOT NULL, allocation TEXT NOT NULL DEFAULT 'open'
);

CREATE TABLE IF NOT EXISTS calendar_exceptions (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL REFERENCES resources(id),
  start INTEGER NOT NULL, end INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS slots (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL REFERENCES resources(id),
  start INTEGER NOT NULL, end INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('free','held','booked','blocked')),
  allocation TEXT NOT NULL DEFAULT 'open',
  version INTEGER NOT NULL DEFAULT 1,
  hold_id TEXT, appointment_id TEXT, block_reason TEXT,
  UNIQUE (resource_id, start)
);
CREATE INDEX IF NOT EXISTS slots_res_start ON slots(resource_id, start);
CREATE INDEX IF NOT EXISTS slots_state ON slots(state, start);

CREATE TABLE IF NOT EXISTS holds (
  id TEXT PRIMARY KEY, party TEXT NOT NULL, actor TEXT NOT NULL,
  request_id TEXT, slot_ids TEXT NOT NULL, purpose TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','committed','released','expired')),
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY, response TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS patients (
  id TEXT PRIMARY KEY, display_name TEXT NOT NULL, phone TEXT, email TEXT,
  language TEXT NOT NULL DEFAULT 'en', consent TEXT NOT NULL DEFAULT '{}',
  x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0, synthetic INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS exam_types (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, modality TEXT NOT NULL,
  duration_min INTEGER NOT NULL, contrast INTEGER NOT NULL DEFAULT 0,
  required TEXT NOT NULL DEFAULT '{}', needs TEXT NOT NULL DEFAULT '[]',
  prep_lead_days INTEGER NOT NULL DEFAULT 0, prep_text_en TEXT, prep_text_fr TEXT
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id),
  patient_id TEXT NOT NULL REFERENCES patients(id),
  source TEXT NOT NULL, hub_referral_id TEXT, referrer TEXT,
  exam_code TEXT NOT NULL REFERENCES exam_types(code), modality TEXT NOT NULL,
  priority INTEGER, protocol TEXT,
  referral_at INTEGER NOT NULL, target_at INTEGER,
  required TEXT NOT NULL DEFAULT '{}', preferred TEXT NOT NULL DEFAULT '{}',
  duration_min INTEGER NOT NULL, prep_lead_days INTEGER NOT NULL DEFAULT 0,
  availability TEXT NOT NULL DEFAULT '[]', unavailable TEXT NOT NULL DEFAULT '[]',
  travel_tier TEXT NOT NULL DEFAULT 'A', inpatient INTEGER NOT NULL DEFAULT 0,
  timed_date INTEGER, short_notice_hours INTEGER,
  status TEXT NOT NULL, validated_at INTEGER, contact_attempts INTEGER NOT NULL DEFAULT 0,
  no_show_count INTEGER NOT NULL DEFAULT 0, reschedule_count INTEGER NOT NULL DEFAULT 0,
  rank_adjust_days REAL NOT NULL DEFAULT 0, rank_adjust_reason TEXT,
  expected_week INTEGER, flags TEXT NOT NULL DEFAULT '[]',
  missing TEXT NOT NULL DEFAULT '[]', removed_reason TEXT, access_token TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_site_status ON requests(site_id, status);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id),
  site_id TEXT NOT NULL, scanner_id TEXT NOT NULL,
  slot_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  status TEXT NOT NULL, booked_by TEXT NOT NULL, actor TEXT NOT NULL,
  policy_version TEXT NOT NULL, score TEXT, via_backfill INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS appts_req ON appointments(request_id);

CREATE TABLE IF NOT EXISTS status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, appointment_id TEXT,
  from_status TEXT, to_status TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, reason TEXT
);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY, group_id TEXT NOT NULL, request_id TEXT NOT NULL,
  hold_id TEXT NOT NULL, kind TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1,
  slot_ids TEXT NOT NULL DEFAULT '[]', backfill_id TEXT, score TEXT,
  token TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
  slot_start INTEGER NOT NULL, scanner_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, responded_at INTEGER
);

CREATE TABLE IF NOT EXISTS backfills (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL, scanner_id TEXT NOT NULL,
  slot_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  status TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 0, tried TEXT NOT NULL DEFAULT '[]',
  hold_id TEXT, created_at INTEGER NOT NULL, closed_at INTEGER, outcome TEXT, offers_sent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, patient_id TEXT, request_id TEXT, recipient TEXT NOT NULL,
  channel TEXT NOT NULL, language TEXT NOT NULL, template TEXT NOT NULL,
  body TEXT NOT NULL, at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_templates (
  key TEXT NOT NULL, language TEXT NOT NULL, version INTEGER NOT NULL,
  body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (key, language, version)
);

CREATE TABLE IF NOT EXISTS worklist (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL, request_id TEXT, kind TEXT NOT NULL,
  detail TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, type TEXT NOT NULL,
  site_id TEXT, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
  hub INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL,
  actor TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT, detail TEXT NOT NULL,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit trail is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit trail is append-only'); END;

CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY, site_id TEXT, modality TEXT, version INTEGER NOT NULL,
  effective_at INTEGER NOT NULL, rules TEXT NOT NULL, note TEXT,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, site_id TEXT
);
`;

export function openDb(file = process.env.DB_FILE || 'data/smart-schedule.db'): DB {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

/**
 * Run fn in an immediate write transaction. SQLite allows one writer at a time, so
 * every hold and commit is serialized; together with slot versions this is what
 * makes double-booking impossible (NFR-11).
 */
export function tx<T>(db: DB, fn: () => T): T {
  if ((db as any).__inTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  (db as any).__inTx = true;
  try {
    const out = fn();
    db.exec('COMMIT');
    (db as any).__inTx = false;
    const hooks: Array<() => void> = (db as any).__afterCommit ?? [];
    (db as any).__afterCommit = [];
    for (const h of hooks) h();
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    (db as any).__afterCommit = [];
    throw e;
  } finally {
    (db as any).__inTx = false;
  }
}

export function json<T>(s: string | null | undefined, fallback: T): T {
  if (s == null || s === '') return fallback;
  return JSON.parse(s) as T;
}

export function all<T = any>(db: DB, sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function get<T = any>(db: DB, sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function run(db: DB, sql: string, ...params: any[]) {
  return db.prepare(sql).run(...params);
}

/** Run fn after the current transaction commits, or now if there is none. */
export function afterCommit(db: DB, fn: () => void) {
  if ((db as any).__inTx) ((db as any).__afterCommit ??= []).push(fn);
  else fn();
}
