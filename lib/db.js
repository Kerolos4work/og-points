import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS attendees (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  member_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  starts_at TEXT,
  ends_at TEXT,
  location TEXT,
  points_value INTEGER NOT NULL DEFAULT 1 CHECK (points_value >= 0 AND points_value <= 10000),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('draft', 'scheduled', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attendance (
  id TEXT PRIMARY KEY,
  attendee_id TEXT NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  checked_in_at TEXT NOT NULL,
  checked_in_by TEXT,
  source TEXT NOT NULL DEFAULT 'admin',
  status TEXT NOT NULL DEFAULT 'attended' CHECK (status IN ('attended', 'cancelled')),
  UNIQUE(attendee_id, event_id)
);

CREATE TABLE IF NOT EXISTS point_entries (
  id TEXT PRIMARY KEY,
  attendee_id TEXT NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  delta INTEGER NOT NULL CHECK (delta != 0),
  type TEXT NOT NULL CHECK (type IN ('attendance', 'bonus', 'adjustment', 'reversal')),
  reason TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  reversal_of TEXT REFERENCES point_entries(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wallet_passes (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('apple', 'google')),
  attendee_id TEXT NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  provider_object_id TEXT NOT NULL,
  serial_number TEXT NOT NULL,
  authentication_token_encrypted TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  pass_updated_at TEXT,
  last_synced_at TEXT,
  last_synced_version INTEGER NOT NULL DEFAULT 0,
  sync_version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'synced', 'failed', 'revoked')),
  last_error TEXT,
  UNIQUE(provider, attendee_id),
  UNIQUE(provider, provider_object_id),
  UNIQUE(provider, serial_number)
);

CREATE TABLE IF NOT EXISTS wallet_outbox (
  id TEXT PRIMARY KEY,
  attendee_id TEXT NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  processed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS apple_device_registrations (
  id TEXT PRIMARY KEY,
  device_library_identifier TEXT NOT NULL,
  push_token TEXT NOT NULL,
  pass_type_identifier TEXT NOT NULL,
  serial_number TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(device_library_identifier, pass_type_identifier, serial_number)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attendance_event ON attendance(event_id, checked_in_at DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_attendee ON attendance(attendee_id, checked_in_at DESC);
CREATE INDEX IF NOT EXISTS idx_points_attendee ON point_entries(attendee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_points_event ON point_entries(event_id);
CREATE INDEX IF NOT EXISTS idx_points_created ON point_entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON wallet_outbox(processed_at, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_apple_registration_serial ON apple_device_registrations(pass_type_identifier, serial_number);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target_type, target_id, created_at DESC);
`;

export function createDatabase(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    const directory = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(directory, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}
