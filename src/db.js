import { DatabaseSync } from 'node:sqlite';

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoints (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT    NOT NULL,
      url        TEXT    NOT NULL,
      secret     TEXT    NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id              TEXT    PRIMARY KEY,
      type            TEXT    NOT NULL,
      payload         TEXT    NOT NULL,
      idempotency_key TEXT    UNIQUE,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id        TEXT    NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      endpoint_id     INTEGER NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      status          TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','delivering','delivered','dead')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      max_attempts    INTEGER NOT NULL DEFAULT 6,
      next_attempt_at INTEGER NOT NULL,
      claimed_at      INTEGER,
      delivered_at    INTEGER,
      last_status     INTEGER,
      last_error      TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      UNIQUE (event_id, endpoint_id)
    );

    CREATE TABLE IF NOT EXISTS delivery_attempts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      attempt_no  INTEGER NOT NULL,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER,
      status_code INTEGER,
      error       TEXT,
      duration_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries (status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint ON deliveries (endpoint_id, id);
  `);
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
