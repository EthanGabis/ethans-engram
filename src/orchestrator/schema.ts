// Orchestrator schema — canonical source for the new-DB schema.
//
// Both `tests/orchestrator/test-helpers.ts` and `scripts/bootstrap-new-db.ts`
// use this so test schema and production schema can never drift.
//
// New DB has:
//   - raw_events / event_subjects (copied from old DB at bootstrap)
//   - legos with v6 additions: gap_sec + scope_key columns, CHECK constraints,
//     retry_count column, 4 partial indexes
//   - system_state (copied from old DB at bootstrap, preserves watermarks)

import type { Database } from "bun:sqlite";

// SCHEMA NOTE: raw_events / event_subjects / lego_subjects / system_state
// match PRODUCTION exactly (verified by inspecting prod DB via PRAGMA table_info).
// Earlier drafts of this schema invented columns ("subjects" on raw_events,
// "kind/id/role" instead of "subject_kind/subject_id/subject_role") that
// didn't match prod — caught at integration time.
//
// Only `legos` is REDESIGNED with v6 additions: CHECK constraints on state
// + grain, plus new columns `gap_sec`, `scope_key`, `retry_count`.

export const V7_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS raw_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              INTEGER NOT NULL,
  source          TEXT    NOT NULL,
  type            TEXT    NOT NULL,
  payload         TEXT    NOT NULL,
  natural_id      TEXT,
  references_json TEXT,
  active          INTEGER,
  -- escape-edit tombstone (2026-06-10): 1 = edited away in source; audit-only,
  -- excluded from narration/display/search (see src/orchestrator/supersede.ts)
  superseded      INTEGER
);

CREATE INDEX IF NOT EXISTS raw_events_ts ON raw_events(ts);
CREATE INDEX IF NOT EXISTS raw_events_source_type ON raw_events(source, type);
CREATE UNIQUE INDEX IF NOT EXISTS raw_events_natural_id ON raw_events(source, natural_id) WHERE natural_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_subjects (
  event_id     INTEGER NOT NULL,
  subject_id   TEXT    NOT NULL,
  subject_kind TEXT    NOT NULL,
  subject_role TEXT    NOT NULL,
  PRIMARY KEY (event_id, subject_id, subject_kind, subject_role),
  FOREIGN KEY (event_id) REFERENCES raw_events(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS legos (
  coord       TEXT    PRIMARY KEY,
  grain       TEXT    NOT NULL CHECK (grain IN ('atom','session','day','week','subject')),
  start_ts    INTEGER NOT NULL,
  end_ts      INTEGER NOT NULL,
  state       TEXT    NOT NULL CHECK (state IN ('pending','dirty','done','failed')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  stats       TEXT,
  subjects    TEXT,
  timeline    TEXT,
  content     TEXT,
  summary     TEXT,
  gap_sec     INTEGER,
  scope_key   TEXT,
  parent_coord TEXT,
  updated_ts  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS legos_pending_atom_by_close
  ON legos(end_ts, gap_sec) WHERE state='pending' AND grain='atom';
CREATE INDEX IF NOT EXISTS legos_pending_atom_by_scope
  ON legos(scope_key, end_ts) WHERE state='pending' AND grain='atom';
CREATE INDEX IF NOT EXISTS legos_pending_by_end_ts
  ON legos(end_ts) WHERE state='pending';
CREATE INDEX IF NOT EXISTS legos_session_by_window
  ON legos(start_ts, end_ts) WHERE grain='session';
CREATE INDEX IF NOT EXISTS legos_by_parent_coord
  ON legos(parent_coord, start_ts) WHERE parent_coord IS NOT NULL;

CREATE TABLE IF NOT EXISTS lego_subjects (
  lego_coord   TEXT NOT NULL,
  subject_id   TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_role TEXT NOT NULL,
  PRIMARY KEY (lego_coord, subject_id, subject_kind, subject_role),
  FOREIGN KEY (lego_coord) REFERENCES legos(coord) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS system_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** Apply the v7 schema to a fresh database. Idempotent — safe to call on
 *  a DB that already has the schema applied. */
export function applyV7Schema(db: Database): void {
  db.exec(V7_SCHEMA);
}

// Backward-compatibility aliases for callers still referencing the v6 names.
// The schema content is the v7 superset (adds parent_coord); v6 callers get
// the newer columns transparently, which is safe because schema is idempotent
// and the new column is nullable.
export const V6_SCHEMA = V7_SCHEMA;
export function applyV6Schema(db: Database): void {
  applyV7Schema(db);
}
