-- Engram schema v0.2
-- The dumb system. Ingestors write rows; nothing else.
-- Derived tables (legos, legos_fts) rebuild from raw_events alone.

PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- The event primitive. Every input from every source lands here.
-- natural_id is the source's own id for this event (uuid/sha/message_id) —
-- used for idempotent re-ingest. Safe to replay the same fixtures repeatedly.
CREATE TABLE IF NOT EXISTS raw_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              INTEGER NOT NULL,
  source          TEXT    NOT NULL,
  type            TEXT    NOT NULL,
  payload         TEXT    NOT NULL,
  natural_id      TEXT,
  references_json TEXT,
  -- escape-edit tombstone (2026-06-10): 1 = this event was edited away in its
  -- source (a Claude transcript abandoned branch). Kept for audit, excluded
  -- from narration/display/search. NOT the same as `active` (narration VOICE).
  superseded      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_raw_events_ts ON raw_events(ts);
CREATE INDEX IF NOT EXISTS idx_raw_events_source_type ON raw_events(source, type);
-- dedup: same source + natural_id = same event, never insert twice
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_events_natural
  ON raw_events(source, natural_id)
  WHERE natural_id IS NOT NULL;

-- One row per subject per event. Populated by the ingestor, never by the LLM.
-- Unique index lets us use INSERT OR IGNORE for re-ingest safety.
CREATE TABLE IF NOT EXISTS event_subjects (
  event_id     INTEGER NOT NULL,
  subject_id   TEXT    NOT NULL,
  subject_kind TEXT    NOT NULL,
  subject_role TEXT    NOT NULL,
  FOREIGN KEY (event_id) REFERENCES raw_events(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_event_subjects_event ON event_subjects(event_id);
CREATE INDEX IF NOT EXISTS idx_event_subjects_subject ON event_subjects(subject_id);
CREATE INDEX IF NOT EXISTS idx_event_subjects_kind ON event_subjects(subject_kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_subjects_unique
  ON event_subjects(event_id, subject_id, subject_kind, subject_role);

-- Derived: legos. One row per (grain, coord).
CREATE TABLE IF NOT EXISTS legos (
  coord        TEXT    PRIMARY KEY,
  grain        TEXT    NOT NULL CHECK (grain IN ('atom','session','day','week','subject')),
  start_ts     INTEGER NOT NULL,
  end_ts       INTEGER NOT NULL,
  state        TEXT    NOT NULL,
  retry_count  INTEGER NOT NULL DEFAULT 0,
  stats        TEXT,
  subjects     TEXT,
  timeline     TEXT,
  content      TEXT,
  summary      TEXT,
  gap_sec      INTEGER,
  scope_key    TEXT,
  parent_coord TEXT,
  updated_ts   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_legos_grain_state ON legos(grain, state);
CREATE INDEX IF NOT EXISTS idx_legos_end_ts ON legos(end_ts);
CREATE INDEX IF NOT EXISTS idx_legos_grain_start_end ON legos(grain, start_ts, end_ts);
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

-- Denormalized lego↔subject edges so `engram subject <id>` can join directly
-- instead of scanning JSON arrays.
CREATE TABLE IF NOT EXISTS lego_subjects (
  lego_coord   TEXT    NOT NULL,
  subject_id   TEXT    NOT NULL,
  subject_kind TEXT    NOT NULL,
  subject_role TEXT    NOT NULL,
  FOREIGN KEY (lego_coord) REFERENCES legos(coord) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lego_subjects_coord ON lego_subjects(lego_coord);
CREATE INDEX IF NOT EXISTS idx_lego_subjects_subject ON lego_subjects(subject_id);
CREATE INDEX IF NOT EXISTS idx_lego_subjects_kind ON lego_subjects(subject_kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lego_subjects_unique
  ON lego_subjects(lego_coord, subject_id, subject_kind, subject_role);

-- FTS5 over narrated content for `engram search "query"`.
CREATE VIRTUAL TABLE IF NOT EXISTS legos_fts USING fts5(
  coord    UNINDEXED,
  grain    UNINDEXED,
  summary,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Keep FTS in sync with legos table via triggers.
CREATE TRIGGER IF NOT EXISTS legos_fts_insert AFTER INSERT ON legos BEGIN
  INSERT INTO legos_fts (coord, grain, summary, content)
    VALUES (new.coord, new.grain, new.summary, new.content);
END;
DROP TRIGGER IF EXISTS legos_fts_update;
CREATE TRIGGER IF NOT EXISTS legos_fts_update AFTER UPDATE OF content, summary ON legos BEGIN
  UPDATE legos_fts
    SET summary = new.summary, content = new.content
    WHERE coord = new.coord;
END;
CREATE TRIGGER IF NOT EXISTS legos_fts_delete AFTER DELETE ON legos BEGIN
  DELETE FROM legos_fts WHERE coord = old.coord;
END;

-- FTS5 over raw event text payloads.
-- Indexed: text. UNINDEXED: id, source, type, ts.
-- Populated via INSERT trigger; delete trigger for cleanup.
-- No UPDATE trigger — raw_events payloads are append-only in practice.
CREATE VIRTUAL TABLE IF NOT EXISTS raw_events_fts USING fts5(
  id UNINDEXED, source UNINDEXED, type UNINDEXED, ts UNINDEXED,
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS raw_events_fts_insert AFTER INSERT ON raw_events
WHEN (
  CASE
    WHEN new.source = 'claude' AND new.type IN ('user_said', 'agent_said')
      THEN json_extract(new.payload, '$.text')
    WHEN new.source = 'gmail'  AND new.type LIKE 'email_%'
      THEN COALESCE(json_extract(new.payload, '$.subject'), '') || ' ' ||
           COALESCE(json_extract(new.payload, '$.snippet'), '')
    WHEN new.source = 'git'    AND new.type = 'commit_pushed'
      THEN json_extract(new.payload, '$.message')
    WHEN new.source = 'agent'  AND new.type LIKE 'note_%'
      THEN json_extract(new.payload, '$.text')
    ELSE NULL
  END
) IS NOT NULL
BEGIN
  INSERT INTO raw_events_fts (id, source, type, ts, text)
  VALUES (new.id, new.source, new.type, new.ts,
    CASE
      WHEN new.source = 'claude' AND new.type IN ('user_said', 'agent_said')
        THEN json_extract(new.payload, '$.text')
      WHEN new.source = 'gmail'  AND new.type LIKE 'email_%'
        THEN COALESCE(json_extract(new.payload, '$.subject'), '') || ' ' ||
             COALESCE(json_extract(new.payload, '$.snippet'), '')
      WHEN new.source = 'git'    AND new.type = 'commit_pushed'
        THEN json_extract(new.payload, '$.message')
      WHEN new.source = 'agent'  AND new.type LIKE 'note_%'
        THEN json_extract(new.payload, '$.text')
    END);
END;

CREATE TRIGGER IF NOT EXISTS raw_events_fts_delete AFTER DELETE ON raw_events
BEGIN
  DELETE FROM raw_events_fts WHERE id = old.id;
END;

-- Engram's own state (last poll timestamps per source, etc).
CREATE TABLE IF NOT EXISTS system_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Reply history per (source, conversation_key). Used by drift detection
-- (Phase 7.2) to gate "user has not replied in the last N months". Single
-- row per conversation; INSERT OR REPLACE keeps MAX(last_replied_ts).
CREATE TABLE IF NOT EXISTS reply_history (
  source           TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  last_replied_ts  INTEGER NOT NULL,
  PRIMARY KEY (source, conversation_key)
);
CREATE INDEX IF NOT EXISTS idx_reply_history_ts
  ON reply_history(source, last_replied_ts);

-- Renew system: blocks table. Holds atoms (Stage 1+2) and later sessions/days/weeks.
-- Parallel to legos during the transition. The future `engram renew` script will
-- rename `legos` → `legos_archive` and rebuild blocks from raw_events.
CREATE TABLE IF NOT EXISTS blocks (
  coord           TEXT    PRIMARY KEY,
  grain           TEXT    NOT NULL,   -- 'atom' | 'session' | 'day' | 'week'
  source          TEXT,                -- atom-grain only: 'claude'|'gmail'|...; NULL for higher grains
  scope_key       TEXT,                -- gap-based sources: sessionId/chat_id/thread_id; NULL for atomic + higher grains
  start_ts        INTEGER NOT NULL,
  end_ts          INTEGER NOT NULL,
  state           TEXT    NOT NULL,    -- 'open' | 'closed' | 'dirty' | 'needs_review'
  voice           TEXT    NOT NULL,    -- 'active' | 'passive' — Decision 3.5
  event_ids       TEXT    NOT NULL,    -- JSON array of integers — Decision 9.7
  summary         TEXT    DEFAULT '',
  sentences_json  TEXT    DEFAULT '',  -- JSON array of strings, each prefixed with [#N] inline cites — Decision 4.2
  updated_ts      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blocks_grain_state ON blocks(grain, state);
CREATE INDEX IF NOT EXISTS idx_blocks_source_scope ON blocks(source, scope_key);
CREATE INDEX IF NOT EXISTS idx_blocks_end_ts ON blocks(end_ts);
CREATE INDEX IF NOT EXISTS idx_blocks_start_end ON blocks(grain, start_ts, end_ts);

-- FTS5 over block summary + content (content derived at read time from sentences_json).
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
  coord    UNINDEXED,
  grain    UNINDEXED,
  summary,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS blocks_fts_insert AFTER INSERT ON blocks BEGIN
  INSERT INTO blocks_fts (coord, grain, summary, content)
  VALUES (new.coord, new.grain, new.summary,
    -- Sentences are stored as a JSON array of strings (each prefixed with [#N]
    -- inline cites). json_each yields each string in `value`, so we join them
    -- directly. Bracket markers go into the FTS index alongside the text;
    -- that's fine — searches for prose words still match cleanly.
    COALESCE(
      (SELECT GROUP_CONCAT(value, ' ')
       FROM json_each(new.sentences_json)),
      ''
    )
  );
END;

CREATE TRIGGER IF NOT EXISTS blocks_fts_update AFTER UPDATE OF summary, sentences_json ON blocks BEGIN
  UPDATE blocks_fts
    SET summary = new.summary,
        content = COALESCE(
          (SELECT GROUP_CONCAT(value, ' ')
           FROM json_each(new.sentences_json)),
          ''
        )
    WHERE coord = new.coord;
END;

CREATE TRIGGER IF NOT EXISTS blocks_fts_delete AFTER DELETE ON blocks BEGIN
  DELETE FROM blocks_fts WHERE coord = old.coord;
END;
