import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import type { Event, Lego, Subject } from "../types";
import { dayCoord, dayCoordToTsRange } from "../grouper/day";
import { weekCoord, weekCoordToTsRange } from "../grouper/week";
import { affectsNarration, DISPLAYABLE_EVENT_SQL } from "../events/predicates";
import { childLegos, parentLegoOf } from "./membership";
import { nowSeconds } from "../clock";
import { ensurePrivateDir, makePrivate } from "../private-files";
import { onEventInserted as orchestratorOnEventInserted } from "../orchestrator/state-machine";
// Inline schema.sql at module-load time — removes a per-call fs read on every `openDb()`.
import SCHEMA_SQL from "./schema.sql" with { type: "text" };

// Resolve fresh on each call so tests (and any runtime that mutates env after
// module load) get the path they expect. Previously cached at module-load
// time, which made test-scoped ENGRAM_DB overrides silently lose to the
// developer's real `~/.engram/engram.db` whenever another test imported
// `src/db/index.ts` first.
export function defaultDbPath(): string {
  return process.env.ENGRAM_DB ?? join(homedir(), ".engram", "engram.db");
}

export function openDb(path: string = defaultDbPath()): Database {
  const onDisk = path !== ":memory:";
  if (onDisk) ensurePrivateDir(path);
  const db = new Database(path, { create: true });
  // Before the first write: SQLite gives the -wal and -shm files the mode of the main file.
  if (onDisk) for (const suffix of ["", "-wal", "-shm"]) makePrivate(path + suffix);
  db.exec(SCHEMA_SQL);
  // Resilience under daemon-vs-HTTP-vs-CLI write contention. WAL is set in
  // the schema; these add a wait-for-lock window and reduce fsync overhead.
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA synchronous = NORMAL");
  // Migration: existing DBs pre-dated the references_json column. CREATE TABLE
  // IF NOT EXISTS won't add new columns to an existing table, so ALTER here.
  const cols = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "references_json")) {
    db.exec(`ALTER TABLE raw_events ADD COLUMN references_json TEXT`);
  }
  if (!cols.some((c) => c.name === "active")) {
    db.exec(`ALTER TABLE raw_events ADD COLUMN active INTEGER`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_events_active ON raw_events(active)`);
  }
  if (!cols.some((c) => c.name === "superseded")) {
    // Escape-edit tombstone (2026-06-10) — see schema.sql. No index: rows are
    // rare and every consumer filters alongside other indexed predicates.
    db.exec(`ALTER TABLE raw_events ADD COLUMN superseded INTEGER`);
  }
  // Idempotent FTS backfill for pre-existing raw events.
  // Runs once per DB lifetime; subsequent opens see ftsCount == targetCount and skip.
  const ftsRow = db.query(`SELECT COUNT(*) AS n FROM raw_events_fts`).get() as { n: number };
  const targetRow = db.query(`
    SELECT COUNT(*) AS n FROM raw_events
    WHERE (source = 'claude' AND type IN ('user_said', 'agent_said'))
       OR (source = 'gmail'  AND type LIKE 'email_%')
       OR (source = 'git'    AND type = 'commit_pushed')
       OR (source = 'agent'  AND type LIKE 'note_%')
       OR source IN ('sms', 'call', 'push', 'photo', 'note', 'health')
  `).get() as { n: number };
  if (ftsRow.n < targetRow.n) {
    db.exec(`
      INSERT INTO raw_events_fts (id, source, type, ts, text)
      SELECT id, source, type, ts,
        CASE
          WHEN source = 'claude' AND type IN ('user_said', 'agent_said')
            THEN json_extract(payload, '$.text')
          WHEN source = 'gmail'  AND type LIKE 'email_%'
            THEN COALESCE(json_extract(payload, '$.subject'), '') || ' ' ||
                 COALESCE(json_extract(payload, '$.snippet'), '')
          WHEN source = 'git'    AND type = 'commit_pushed'
            THEN json_extract(payload, '$.message')
          WHEN source = 'agent'  AND type LIKE 'note_%'
            THEN json_extract(payload, '$.text')
          WHEN source = 'sms'    THEN json_extract(payload, '$.body')
          WHEN source = 'call'   THEN json_extract(payload, '$.contact')
          WHEN source = 'push'   THEN COALESCE(json_extract(payload, '$.title'), '') || ' ' ||
                                       COALESCE(json_extract(payload, '$.text'), '')
          WHEN source = 'photo'  THEN json_extract(payload, '$.caption')
          WHEN source = 'note'   THEN COALESCE(json_extract(payload, '$.title'), '') || ' ' ||
                                       COALESCE(json_extract(payload, '$.text'), '')
          WHEN source = 'health' THEN json_extract(payload, '$.text')
        END
      FROM raw_events
      WHERE ((source = 'claude' AND type IN ('user_said', 'agent_said'))
          OR (source = 'gmail'  AND type LIKE 'email_%')
          OR (source = 'git'    AND type = 'commit_pushed')
          OR (source = 'agent'  AND type LIKE 'note_%')
          OR source IN ('sms', 'call', 'push', 'photo', 'note', 'health'))
        AND id NOT IN (SELECT id FROM raw_events_fts);
    `);
  }
  return db;
}

// =====================
// Natural-key extraction (for idempotent re-ingest)
// =====================

/**
 * Per-source natural id. If the source doesn't provide an explicit id, we
 * fall back to a SHA of (source, ts, type, payload-json) so dedup always
 * works. No event gets re-inserted on re-ingest.
 */
export function naturalKey(event: Event): string {
  const p = event.payload as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  let sourceKey: string | null = null;
  switch (event.source) {
    case "claude":
      sourceKey = str(p.uuid);
      break;
    case "git":
      sourceKey = str(p.sha);
      break;
    case "gmail":
      sourceKey = str(p.message_id);
      break;
    case "calendar":
      sourceKey = str(p.uid) ?? str(p.event_id) ?? str(p.id);
      break;
    case "imessage":
      sourceKey = str(p.message_id);
      break;
    case "agent":
      sourceKey = str(p.note_id) ?? str(p.id);
      break;
  }
  if (sourceKey) return sourceKey;
  // Deterministic fallback: hash of the event's identity-bearing fields.
  const h = createHash("sha1");
  h.update(`${event.source}\0${event.ts}\0${event.type}\0${JSON.stringify(event.payload)}`);
  return `sha1:${h.digest("hex").slice(0, 20)}`;
}

// =====================
// Writes (idempotent)
// =====================

export interface InsertResult {
  id: number;
  inserted: boolean; // true if newly inserted, false if UNIQUE dedup ignored it
  dirtied: string[]; // coords marked dirty by this insert's cascade (empty for silent or duplicate)
}

// =====================
// Ensure helpers (eager placeholders for reactive daemon)
// =====================

/**
 * Upsert an 'empty' placeholder week lego for the week containing ts.
 * Never flipped dirty directly by events — only propagateDirtyFromNarration
 * does that when a child day completes narration. Idempotent.
 */
export function ensureWeekLego(db: Database, ts: number): void {
  const coord = weekCoord(ts);
  const range = weekCoordToTsRange(coord);
  const start = range?.start ?? ts;
  const end = range?.end ?? ts + 7 * 86400;
  db.query(
    `INSERT OR IGNORE INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
     VALUES (?, 'week', ?, ?, 'empty', '{}', '[]', '', '', '', ?)`,
  ).run(coord, start, end, nowSeconds());
}

/**
 * Flip a narratable lego to dirty so replay re-narrates it. Returns true if
 * we changed the row, false otherwise (row missing, or already dirty).
 *
 * State inclusion: 'done' AND 'empty'. 'empty' is the placeholder state
 * created by ensureTickLego/ensureSessionLego/ensureWeekLego — newly-created
 * week rows start 'empty' and must be flippable so propagateDirtyFromNarration
 * can mark them dirty after their child day narrates. Without 'empty' in the
 * allow-list, a first-ever narration of a day would leave its parent week
 * stuck in 'empty' forever (the dirty-only replay path queries WHERE
 * state='dirty' so 'empty' weeks never narrate).
 *
 * 'dirty' rows are excluded (idempotent no-op) — nothing to change.
 */
export function markLegoDirty(db: Database, coord: string): boolean {
  const result = db
    .query(`UPDATE legos SET state = 'dirty' WHERE coord = ? AND state IN ('done', 'empty')`)
    .run(coord);
  return (result.changes ?? 0) > 0;
}

/**
 * Single-lego dirty check. Returns true iff the lego exists and is in
 * state='dirty'. Used by call sites that need a one-shot probe — for
 * hot-path N-coord sorts, prefer getLegoStates batch query.
 */
export function isLegoDirty(db: Database, coord: string): boolean {
  const row = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as
    | { state: string }
    | undefined;
  return row?.state === "dirty";
}

/**
 * Batch-query lego states for a list of coords. Returns a Map; unknown
 * coords simply don't appear in the map (treat as non-dirty).
 * Used by replay sort helpers to avoid N separate SELECTs per sort pass.
 */
export function getLegoStates(
  db: Database,
  coords: string[],
): Map<string, Lego["state"]> {
  if (coords.length === 0) return new Map();
  const placeholders = coords.map(() => "?").join(", ");
  const rows = db
    .query(`SELECT coord, state FROM legos WHERE coord IN (${placeholders})`)
    .all(...coords) as Array<{ coord: string; state: Lego["state"] }>;
  return new Map(rows.map((r) => [r.coord, r.state]));
}

/**
 * Ensures a day lego row exists in 'dirty' state, regardless of whether the
 * day was previously narrated. If the row exists and is 'done', flip it to
 * 'dirty'. If it doesn't exist yet (passive-only brand-new day — no session
 * has seeded it), INSERT an empty placeholder in 'dirty' state so the day
 * pass picks it up. Idempotent.
 *
 * Returns true if the row went from nonexistent/done → dirty; false if it
 * was already 'dirty' (or some non-'done' state we don't flip).
 */
export function ensureDayDirty(db: Database, ts: number): boolean {
  const coord = dayCoord(ts);
  const existing = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as
    | { state: string }
    | undefined;
  if (!existing) {
    const range = dayCoordToTsRange(coord);
    const start = range?.start ?? ts;
    const end = range?.end ?? ts + 86400;
    db.query(
      `INSERT OR IGNORE INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
       VALUES (?, 'day', ?, ?, 'dirty', '{}', '[]', '', '', '', ?)`,
    ).run(coord, start, end, nowSeconds());
    return true;
  }
  if (existing.state === "done") {
    return markLegoDirty(db, coord);
  }
  return false;
}

/**
 * Called after a session lego is persisted (state='done'). Propagates upward
 * by dirtying the parent day so the day re-narrates with the new session
 * content. Idempotent: markLegoDirty is a no-op unless the day is currently
 * 'done', so callers don't need to check state.
 *
 * Callers should pass the session's `start_ts` (not `end_ts`) so a session
 * that crosses midnight dirties the day it BEGAN in — matching the canonical
 * start-anchor membership rule in membership.ts.
 */
export function markDayDirtyFromSessionTs(db: Database, ts: number): boolean {
  return markLegoDirty(db, dayCoord(ts));
}

/**
 * Called after a day lego is persisted (state='done'). Propagates upward by
 * dirtying the parent week. Same idempotency semantics as the session-to-day
 * hook.
 *
 * Callers should pass the day's `start_ts` (not `end_ts`) so a day whose
 * end_ts falls on the first second of the next week still dirties the
 * correct week — matching the start-anchor rule in membership.ts.
 */
export function markWeekDirtyFromDayTs(db: Database, ts: number): boolean {
  return markLegoDirty(db, weekCoord(ts));
}

export interface DirtyLegoRow {
  coord: string;
  grain: string;
  dirty_since: number;
  content_len: number;
}

export function getDirtyLegos(db: Database): DirtyLegoRow[] {
  const rows = db.query(
    `SELECT coord, grain, updated_ts AS dirty_since, LENGTH(COALESCE(content, '')) AS content_len
     FROM legos
     WHERE state = 'dirty'
     ORDER BY grain, start_ts ASC`,
  ).all() as any[];
  return rows.map((r) => ({
    coord: r.coord,
    grain: r.grain,
    dirty_since: r.dirty_since,
    content_len: r.content_len,
  }));
}

/**
 * Called when a new raw event lands inside an existing atom's time range.
 * DELETES the covering atom lego so the next replay() call's atom pass
 * re-forms the atom landscape from raw events via detectAtoms(). This is
 * the only correctness-safe strategy:
 *   - The atom's persisted stats.event_ids is the OLD event-id list.
 *     Re-narrating in place would either drop the new event (filtering by
 *     stale ids) or over-count (using time range but stats now wrong).
 *   - Worse: the new event might cross a same-author break, a maxEvents
 *     cap, or a freshStartType boundary — meaning the atom's BOUNDARIES
 *     are wrong, not just its content. There's no in-place fix.
 *
 * After deletion, the next replay() atom pass:
 *   - sees the new event in the raw stream,
 *   - re-groups via detectAtoms (handles all split logic),
 *   - persists whatever atoms are now correct (may be 1 with same coord,
 *     1 with a different coord, or 2+ atoms after a split).
 *
 * Returns the coord of the deleted atom (for cascade tracking) or null
 * if no atom covered the event ts.
 *
 * Cascade ripple: deleting an atom lego means any tick/session/day lego
 * that consumed its summary is now stale. Caller (cascadeDirty) handles
 * the cascade by also dirtying the containing tick/session/day legos so
 * they re-narrate with the re-formed atom landscape.
 */
export function deleteAtomLegoCoveringEventTs(db: Database, ts: number): string | null {
  const atom = db
    .query(
      `SELECT coord FROM legos
        WHERE grain = 'atom'
          AND start_ts <= ? AND end_ts > ?
        ORDER BY start_ts ASC
        LIMIT 1`,
    )
    .get(ts, ts) as { coord: string } | undefined;
  if (!atom) return null;
  db.query(`DELETE FROM legos WHERE coord = ?`).run(atom.coord);
  return atom.coord;
}

/**
 * Grain-aware dirty-cascade. When a new event lands, legos whose window
 * contains it may need to re-narrate. Reactive-daemon shape:
 *   - atom: deleteAtomLegoCoveringEventTs deletes any existing atom lego
 *     whose time range covers the new event ts. The atom's persisted
 *     event_ids are stale (and boundaries may be wrong if the new event
 *     triggers a split). Strategy: delete and let replay() re-detect via
 *     detectAtoms(). The deleted atom's coord is pushed to dirtied so
 *     callers can see what was invalidated.
 *   - day: ensureDayDirty creates or flips the day lego for every narratable
 *     event. Always dirty so the day pass picks it up.
 *   - week: ensureWeekLego upserts an 'empty' placeholder — never directly
 *     dirtied by events. Week re-dirties only via day-narration propagation
 *     (markWeekDirtyFromDayTs, called after a day lego reaches state='done').
 *     Keeps weeks from flapping on every commit or email during a catchup walk.
 *
 * Silent events (agent_read) skip this entirely via affectsNarration() at the
 * call site — they observe legos but don't change the underlying history.
 *
 * Session/atom placeholders are NOT created here. Session legos are scratchpad
 * outputs of the day handler in the orchestrator path; atom creation is
 * deferred to the orchestrator's `onEventInserted`. This is the legacy
 * fallback path; with ENGRAM_ORCHESTRATOR default-on (Phase 11), it only
 * runs when explicitly opted out via ENGRAM_ORCHESTRATOR=0.
 *
 * `wasInserted` is retained for parity with the orchestrator signature but is
 * no longer threaded into session-extension logic (no session helpers here).
 */
export function cascadeDirty(db: Database, event: Event, _wasInserted: boolean): string[] {
  const dirtied: string[] = [];
  const ts = event.ts;

  // Atom-range collision: delete the covering atom lego so replay() re-detects.
  // The atom's containing day still needs to be dirtied (below).
  const deletedAtomCoord = deleteAtomLegoCoveringEventTs(db, ts);
  if (deletedAtomCoord) dirtied.push(deletedAtomCoord);

  if (ensureDayDirty(db, ts)) dirtied.push(dayCoord(ts));
  ensureWeekLego(db, ts);
  return dirtied;
}

/**
 * When a user-sent email lands in an existing thread, retroactively activate
 * any prior inbound (email_received) messages on the same thread so they get
 * narrated. The forward classifier (connectors/gmail) only sees freshly-polled
 * events — emails already in the DB with active=NULL/0 won't be re-classified.
 * This function closes that gap.
 *
 * Idempotency / safety:
 * - WHERE excludes already-active rows, so re-running insertEvent on the same
 *   email is a no-op (after the first call activates everything).
 * - markLegoDirty(coord) is itself idempotent — only flips legos in state
 *   ('done', 'empty'); already-dirty rows pass through.
 *
 * Bounded work (Opus #5):
 * - LIMIT `maxAffected` caps the rows touched in a single insert's transaction.
 *   Pathological threads (mailing list with 10k+ msgs) can't hold the write
 *   lock indefinitely. If we hit the cap, we log a warning — a follow-up
 *   `engram backfill-active` run (or simply the next email_sent on the same
 *   thread, since this function is idempotent) will catch the remainder.
 *
 * Race condition (deferred to v2):
 * - TODO: If insertEvent runs concurrently with a cascade-replay over the same
 *   thread's days, the replay might read pre-flipped rows. Acceptable for v1
 *   because (a) cascade re-narration is the primary recovery mechanism, and
 *   (b) markLegoDirty will queue the days for re-narration on the next pass.
 *
 * Query plan:
 *   With ANALYZE statistics present:
 *     SEARCH s USING INDEX idx_event_subjects_subject (subject_id=?)
 *     SEARCH e USING INTEGER PRIMARY KEY (rowid=?)
 *   Without ANALYZE (cold DB):
 *     SEARCH s USING INDEX idx_event_subjects_kind (subject_kind=?)
 *     SEARCH e USING INTEGER PRIMARY KEY (rowid=?)
 *   Both plans complete in <10ms on the longest thread in the DB (3050 rows).
 */
function retroactivelyActivateThread(
  db: Database,
  threadId: string,
  sentTs: number,
  lookbackDays: number = 30,
  maxAffected: number = 500,
): string[] {
  const lookbackTs = sentTs - lookbackDays * 86400;
  const affected = db
    .query(
      `SELECT e.id, e.ts FROM raw_events e
       JOIN event_subjects s ON s.event_id = e.id
       WHERE s.subject_kind='thread' AND s.subject_id=?
         AND e.source='gmail' AND e.type='email_received'
         AND (e.active IS NULL OR e.active = 0)
         AND e.ts >= ?
       LIMIT ?`,
    )
    .all(threadId, lookbackTs, maxAffected) as Array<{ id: number; ts: number }>;
  if (affected.length === 0) return [];

  // Update active=1. Already-1 rows are excluded by the SELECT's WHERE, so this
  // is naturally idempotent on retry.
  const ids = affected.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  db.query(`UPDATE raw_events SET active=1 WHERE id IN (${placeholders})`).run(...ids);

  // Dirty the containing DAY legos so the orchestrator re-narrates the day
  // with the now-active events. We derive day coords directly from each
  // event's ts via dayCoord — no need to query legos here (markLegoDirty
  // handles missing rows by no-op). Day-coord dirtying replaces tick-coord
  // dirtying after Phase 11 dropped the tick grain; propagateUpward inside
  // the orchestrator's drain handles session/week cascades.
  const daysToDirty = new Set<string>();
  for (const r of affected) {
    daysToDirty.add(dayCoord(r.ts));
  }
  const dirtied: string[] = [];
  for (const coord of daysToDirty) {
    if (markLegoDirty(db, coord)) {
      dirtied.push(coord);
    }
  }

  if (affected.length === maxAffected) {
    // Hit the LIMIT cap. There may be more inactive rows on this thread that
    // we won't reach this insert. A follow-up `engram backfill-active` run or
    // simply another email_sent on the same thread (since this function is
    // idempotent) will activate the remainder.
    process.stderr.write(
      `retroactive: thread ${threadId}: hit LIMIT ${maxAffected}; rerun backfill to catch remainder\n`,
    );
  }
  return dirtied;
}

export function insertEvent(db: Database, event: Event, opts: { cascade?: boolean } = {}): InsertResult {
  // cascade=false → a PURE raw_events deposit: insert the row (+ subjects) but SKIP the
  // narration cascade (onEventInserted placeholders + gmail retroactive activation). For bulk
  // history imports, so that out-of-window history doesn't create dirty day legos that
  // the catchup drain would narrate — the windowed rehydrate is the narration authority.
  const cascade = opts.cascade !== false;
  const nid = naturalKey(event);
  const refsJson =
    event.references && event.references.length > 0 ? JSON.stringify(event.references) : null;
  // Wrap the raw_events INSERT + cascade in a single transaction so the
  // reactive daemon can't observe torn state (raw_event row present but
  // placeholder lego missing) if the process dies mid-write. We use
  // `.immediate()` (BEGIN IMMEDIATE) instead of the deferred default so
  // multi-writer contention (CLI + daemon + HTTP) fails fast with SQLITE_BUSY
  // honoring busy_timeout, instead of upgrading mid-transaction.
  return db.transaction((): InsertResult => {
    // INSERT OR IGNORE: `changes` is 1 when the row was inserted, 0 when the
    // UNIQUE constraint caused it to be ignored. `lastInsertRowid` is NOT
    // reliable when ignored — it keeps the value from the previous successful
    // insert on this connection. Use `changes` for the wasInserted test.
    const result = db
      .query(
        `INSERT OR IGNORE INTO raw_events (ts, source, type, payload, natural_id, references_json, active)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.ts,
        event.source,
        event.type,
        JSON.stringify(event.payload),
        nid,
        refsJson,
        event.active === undefined ? null : event.active ? 1 : 0,
      );

    const wasInserted = result.changes > 0;
    let eventId = wasInserted ? Number(result.lastInsertRowid) : 0;

    if (!wasInserted && nid) {
      const existing = db
        .query(`SELECT id FROM raw_events WHERE source = ? AND natural_id = ?`)
        .get(event.source, nid) as { id: number } | undefined;
      if (existing) eventId = existing.id;
    }

    if (wasInserted && eventId > 0 && event.subjects.length > 0) {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO event_subjects (event_id, subject_id, subject_kind, subject_role)
         VALUES (?, ?, ?, ?)`,
      );
      for (const s of event.subjects) {
        stmt.run(eventId, s.id, s.kind, s.role);
      }
    }

    // Dirty-cascade only on real new state. Dedup-ignores don't change history
    // (same event already recorded); silent events (agent_read) observe without
    // contributing to narrative — they skip the cascade via predicate.
    //
    // Behind ENGRAM_ORCHESTRATOR=1: route through the orchestrator's state
    // machine instead. onEventInserted creates atom + day + week placeholders
    // as 'pending' (vs cascadeDirty's 'empty'). REQUIRES v6 schema — older DBs
    // without the legos.state CHECK constraint will silently accept either, but
    // bootstrapped DBs reject 'empty'. Also fixes the documented "atom gap" —
    // cascadeDirty deletes the covering atom but never recreates it;
    // onEventInserted creates the atom placeholder.
    let dirtied: string[] = [];
    if (cascade && wasInserted && affectsNarration(event)) {
      if (process.env.ENGRAM_ORCHESTRATOR !== "0") {
        // onEventInserted requires event.id to populate atom event_ids — the
        // input `event` has no id (id is assigned by SQLite above), so merge
        // the freshly-assigned eventId in. Synthetic events without id throw
        // in ensurePendingAtomForEvent (matches production detectAtoms).
        dirtied = orchestratorOnEventInserted(db, { ...event, id: eventId });
      } else {
        dirtied = cascadeDirty(db, event, wasInserted);
      }
    }

    // Retroactive thread activation: when a user sends an email on an existing
    // thread, flip prior email_received rows on the same thread to active=1 and
    // dirty their day legos so cascade re-narrates them as part of the user's
    // exchange. Forward-classifier only catches freshly-polled events; this
    // closes the gap for emails already in the DB. See retroactivelyActivateThread.
    if (cascade && wasInserted && event.source === "gmail" && event.type === "email_sent") {
      const threadId = event.payload?.thread_id;
      if (typeof threadId === "string" && threadId) {
        const retroDirtied = retroactivelyActivateThread(db, threadId, event.ts);
        dirtied.push(...retroDirtied);
      }
    }

    return { id: eventId, inserted: wasInserted, dirtied };
  }).immediate();
}

export function upsertLego(db: Database, lego: Lego): void {
  db.query(
    `INSERT INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(coord) DO UPDATE SET
       state      = excluded.state,
       stats      = excluded.stats,
       subjects   = excluded.subjects,
       timeline   = excluded.timeline,
       content    = excluded.content,
       summary    = excluded.summary,
       updated_ts = excluded.updated_ts`,
  ).run(
    lego.coord,
    lego.grain,
    lego.start_ts,
    lego.end_ts,
    lego.state,
    JSON.stringify(lego.stats),
    JSON.stringify(lego.subjects),
    lego.timeline,
    lego.content,
    lego.summary,
    nowSeconds(),
  );
  // Populate the denormalized lego_subjects table so `engram subject <id>`
  // can resolve to legos via a fast index join. Subjects are ingestor-
  // deterministic, so we clear + re-insert on every upsert.
  db.query(`DELETE FROM lego_subjects WHERE lego_coord = ?`).run(lego.coord);
  if (lego.subjects.length > 0) {
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO lego_subjects (lego_coord, subject_id, subject_kind, subject_role) VALUES (?, ?, ?, ?)`,
    );
    for (const s of lego.subjects) {
      stmt.run(lego.coord, s.id, s.kind, s.role);
    }
  }
}

export function setState(db: Database, key: string, value: string): void {
  db.query(
    `INSERT INTO system_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function getState(db: Database, key: string): string | undefined {
  const row = db.query(`SELECT value FROM system_state WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function clearState(db: Database, key: string): void {
  db.query(`DELETE FROM system_state WHERE key = ?`).run(key);
}

export function getLastPollTs(db: Database, source: string): number | null {
  const v = getState(db, `last_poll_ts:${source}`);
  if (v === undefined) return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

export function setLastPollTs(db: Database, source: string, ts: number): void {
  setState(db, `last_poll_ts:${source}`, String(ts));
}

// =====================
// Reads
// =====================

export function parseLegoRow(row: any): Lego {
  return {
    coord: row.coord,
    grain: row.grain,
    start_ts: row.start_ts,
    end_ts: row.end_ts,
    state: row.state,
    stats: JSON.parse(row.stats ?? "{}"),
    subjects: JSON.parse(row.subjects ?? "[]") as Subject[],
    timeline: row.timeline ?? "",
    content: row.content ?? "",
    summary: row.summary ?? "",
  };
}

export function getLego(db: Database, coord: string): Lego | undefined {
  const row = db.query(`SELECT * FROM legos WHERE coord = ?`).get(coord) as any;
  return row ? parseLegoRow(row) : undefined;
}

export function getLegosByGrain(
  db: Database,
  grain: Lego["grain"],
  opts: { limit?: number; order?: "asc" | "desc" } = {},
): Lego[] {
  const order = opts.order ?? "desc";
  const limit = opts.limit ?? 50;
  const rows = db
    .query(
      `SELECT * FROM legos WHERE grain = ? ORDER BY end_ts ${order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
    )
    .all(grain, limit) as any[];
  return rows.map(parseLegoRow);
}

export function getLatestLego(db: Database, grain: Lego["grain"]): Lego | undefined {
  const row = db
    .query(`SELECT * FROM legos WHERE grain = ? ORDER BY end_ts DESC LIMIT 1`)
    .get(grain) as any;
  return row ? parseLegoRow(row) : undefined;
}

export function getChildLegos(db: Database, parentLego: Lego): Lego[] {
  return childLegos(db, parentLego);
}

export function getParentLego(db: Database, childLego: Lego): Lego | undefined {
  return parentLegoOf(db, childLego);
}

export function getPrevLego(db: Database, lego: Lego): Lego | undefined {
  const row = db
    .query(
      `SELECT * FROM legos
       WHERE grain = ? AND end_ts < ?
       ORDER BY end_ts DESC LIMIT 1`,
    )
    .get(lego.grain, lego.end_ts) as any;
  return row ? parseLegoRow(row) : undefined;
}

export function getNextLego(db: Database, lego: Lego): Lego | undefined {
  const row = db
    .query(
      `SELECT * FROM legos
       WHERE grain = ? AND end_ts > ?
       ORDER BY end_ts ASC LIMIT 1`,
    )
    .get(lego.grain, lego.end_ts) as any;
  return row ? parseLegoRow(row) : undefined;
}

/**
 * Make a natural-language query safe for FTS5 MATCH.
 *
 * Bare hyphens, dots, and quotes in an unquoted phrase cause FTS5 to throw a
 * "fts5 syntax error" (exit-2). If the caller hasn't supplied any explicit FTS
 * operator (no double-quotes, no " OR ", no "NOT", no "*"), we wrap every
 * whitespace-split token in double-quotes so the token is matched as a literal
 * phrase rather than parsed as an FTS expression.
 *
 * Examples:
 *   "self-learn"          → `"self-learn"`
 *   "foo.bar baz"         → `"foo.bar" "baz"`
 *   '"exact phrase"'      → unchanged (explicit quoted phrase)
 *   "foo OR bar"          → unchanged (explicit operator)
 *   "rapt*"               → unchanged (prefix wildcard)
 */
export function sanitizeFtsQuery(q: string): string {
  const trimmed = q.trim();
  if (!trimmed) return trimmed;
  // Already has explicit FTS syntax — leave it alone.
  if (trimmed.includes('"')) return trimmed;
  if (/ OR | NOT /.test(trimmed)) return trimmed;
  if (trimmed.includes("*")) return trimmed;
  // No operators: wrap each token in double-quotes to treat as literal.
  return trimmed
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => `"${t}"`)
    .join(" ");
}

export interface SearchHit {
  coord: string;
  grain: string;
  summary: string;
  snippet: string;
  end_ts: number;
  rank: number; // FTS5 bm25-like rank (lower = more relevant)
}

export function searchLegos(
  db: Database,
  query: string,
  opts: { limit?: number; grain?: string; since?: number; until?: number; source?: string } = {},
): SearchHit[] {
  const limit = opts.limit ?? 20;
  const safeQuery = sanitizeFtsQuery(query);
  const clauses: string[] = [`legos_fts MATCH ?`];
  const params: any[] = [safeQuery];
  if (opts.grain) {
    clauses.push(`legos.grain = ?`);
    params.push(opts.grain);
  }
  // source filter — the atom's origin lives in stats.$.source (no source column on legos). Powers `find "x" in mail`.
  if (opts.source) { clauses.push(`json_extract(legos.stats, '$.source') = ?`); params.push(opts.source); }
  if (opts.since !== undefined) { clauses.push(`legos.start_ts >= ?`); params.push(opts.since); }
  if (opts.until !== undefined) { clauses.push(`legos.start_ts < ?`); params.push(opts.until); }
  const rows = db
    .query(
      `SELECT legos.coord, legos.grain, legos.summary, legos.end_ts, rank AS rk,
              snippet(legos_fts, 3, '[', ']', '…', 10) AS snip
       FROM legos_fts
       JOIN legos ON legos.coord = legos_fts.coord
       WHERE ${clauses.join(" AND ")}
       ORDER BY legos.end_ts DESC
       LIMIT ?`,
    )
    .all(...params, limit) as any[];
  return rows.map((r) => ({
    coord: r.coord,
    grain: r.grain,
    summary: r.summary,
    snippet: r.snip ?? "",
    end_ts: r.end_ts,
    rank: r.rk ?? 0,
  }));
}

export interface RawSearchHit {
  id: number;
  short_id: string;  // base36 form — what `engram <id>` actually accepts
  source: string;
  type: string;
  ts: number;
  snippet: string;
  rank: number;
}

export function searchRawEvents(
  db: Database,
  query: string,
  opts: { limit?: number; source?: string; since?: number; until?: number } = {},
): RawSearchHit[] {
  const limit = Math.min(200, opts.limit ?? 20);
  const safeQuery = sanitizeFtsQuery(query);
  const clauses = [
    "raw_events_fts MATCH ?",
    // exclude tombstoned (escape-edit superseded) events — their FTS mirror
    // rows survive the tombstone (no UPDATE trigger), so filter by id here.
    "id NOT IN (SELECT id FROM raw_events WHERE superseded = 1)",
  ];
  const args: (string | number)[] = [safeQuery];
  if (opts.source) {
    clauses.push("source = ?");
    args.push(opts.source);
  }
  if (opts.since !== undefined) { clauses.push("ts >= ?"); args.push(opts.since); }
  if (opts.until !== undefined) { clauses.push("ts < ?"); args.push(opts.until); }
  const sql = `
    SELECT id, source, type, ts,
           snippet(raw_events_fts, 4, '[', ']', '…', 12) AS snippet,
           rank
    FROM raw_events_fts
    WHERE ${clauses.join(" AND ")}
    ORDER BY ts DESC
    LIMIT ?
  `;
  const rows = db.query(sql).all(...args, limit) as Array<Omit<RawSearchHit, "short_id">>;
  // Append short_id so the agent can chain `search → engram <short_id>` directly.
  // Without this, the bare numeric id from search isn't accepted by the
  // event-drilldown dispatcher (which needs the base36 form), forcing the
  // agent into a 3-call detour through `engram raw --since X --until X+1`
  // just to read a body it could've read in 2 calls.
  return rows.map((r) => ({ ...r, short_id: shortIdOf({ id: r.id }) }));
}

/** Legos touching a given subject id, most-recent first. */
export function getLegosBySubject(
  db: Database,
  subjectId: string,
  opts: { kind?: string; grain?: string; limit?: number } = {},
): Lego[] {
  const limit = opts.limit ?? 10;
  const clauses: string[] = [`ls.subject_id = ?`];
  const params: any[] = [subjectId];
  if (opts.kind) {
    clauses.push(`ls.subject_kind = ?`);
    params.push(opts.kind);
  }
  if (opts.grain) {
    clauses.push(`legos.grain = ?`);
    params.push(opts.grain);
  }
  const rows = db
    .query(
      `SELECT legos.* FROM legos
       JOIN lego_subjects ls ON ls.lego_coord = legos.coord
       WHERE ${clauses.join(" AND ")}
       GROUP BY legos.coord
       ORDER BY legos.end_ts DESC
       LIMIT ?`,
    )
    .all(...params, limit) as any[];
  return rows.map(parseLegoRow);
}

export type TimeGrain = Extract<Lego["grain"], "session" | "day" | "week">;

export function getLegosInRange(
  db: Database,
  startTs: number,
  endTs: number,
  grains?: TimeGrain[],
): Lego[] {
  const selected = grains && grains.length > 0 ? grains : ["session", "day", "week"];
  const placeholders = selected.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT * FROM legos
       WHERE end_ts > ? AND start_ts < ?
         AND grain IN (${placeholders})
       ORDER BY start_ts ASC`,
    )
    .all(startTs, endTs, ...selected) as any[];
  return rows.map(parseLegoRow);
}

export function getSubjectsForLegos(
  db: Database,
  coords: string[],
): Map<string, string[]> {
  if (coords.length === 0) return new Map();
  const placeholders = coords.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT lego_coord, subject_id
       FROM lego_subjects
       WHERE lego_coord IN (${placeholders})
       GROUP BY lego_coord, subject_id
       ORDER BY lego_coord ASC, subject_id ASC`,
    )
    .all(...coords) as Array<{ lego_coord: string; subject_id: string }>;

  const out = new Map<string, string[]>();
  for (const row of rows) {
    const list = out.get(row.lego_coord) ?? [];
    list.push(row.subject_id);
    out.set(row.lego_coord, list);
  }
  return out;
}

export interface NoteWindowRow {
  id: string;
  type: string;
  text: string;
  refs: string[];
  ts: number;
}

export function getNotesInRange(
  db: Database,
  startTs: number,
  endTs: number,
): NoteWindowRow[] {
  const rows = db
    .query(
      `SELECT id, natural_id, type, payload, ts, references_json
       FROM raw_events
       WHERE source = 'agent'
         AND type LIKE 'note_%'
         AND ts >= ? AND ts < ?
       ORDER BY ts DESC`,
    )
    .all(startTs, endTs) as Array<{
      id: number;
      natural_id: string | null;
      type: string;
      payload: string;
      ts: number;
      references_json: string | null;
    }>;

  return rows.map((row) => {
    let text = "";
    let refs: string[] = [];
    try {
      const payload = JSON.parse(row.payload) as { text?: string };
      text = payload.text ?? "";
    } catch {
      text = "";
    }
    if (row.references_json) {
      try {
        refs = JSON.parse(row.references_json) as string[];
      } catch {
        refs = [];
      }
    }
    return {
      id: row.natural_id ?? `n_${row.id.toString(36)}`,
      type: row.type.replace(/^note_/, ""),
      text,
      refs,
      ts: row.ts,
    };
  });
}

export interface LifelineLegoRow {
  coord: string;
  grain: TimeGrain;
  start_ts: number;
  summary: string;
  event_count: number;
}

export function getLifelineForSubject(
  db: Database,
  subjectId: string,
  startTs: number,
  endTs: number,
  grains: TimeGrain[],
): LifelineLegoRow[] {
  if (grains.length === 0) return [];
  const placeholders = grains.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT l.coord, l.grain, l.start_ts, l.summary,
              COALESCE(
                json_extract(l.stats, '$.events'),
                (
                  SELECT COUNT(*)
                  FROM raw_events e
                  WHERE e.ts >= l.start_ts
                    AND e.ts < l.end_ts
                    AND e.${DISPLAYABLE_EVENT_SQL}
                ),
                0
              ) AS event_count
       FROM lego_subjects ls
       JOIN legos l ON ls.lego_coord = l.coord
       WHERE ls.subject_id = ?
         AND l.start_ts >= ? AND l.start_ts < ?
         AND l.grain IN (${placeholders})
       GROUP BY l.coord
       ORDER BY l.start_ts ASC`,
    )
    .all(subjectId, startTs, endTs, ...grains) as LifelineLegoRow[];
  return rows.map((row) => ({
    coord: row.coord,
    grain: row.grain,
    start_ts: row.start_ts,
    summary: row.summary ?? "",
    event_count: Number(row.event_count ?? 0),
  }));
}

export interface ConvergenceRow {
  a: string;
  b: string;
  coord: string;
  start_ts: number;
}

export function getConvergencesInRange(
  db: Database,
  startTs: number,
  endTs: number,
): ConvergenceRow[] {
  return db
    .query(
      `SELECT ls1.subject_id AS a, ls2.subject_id AS b,
              l.coord, l.start_ts
       FROM lego_subjects ls1
       JOIN lego_subjects ls2 ON ls1.lego_coord = ls2.lego_coord
       JOIN legos l ON l.coord = ls1.lego_coord
       WHERE l.start_ts >= ? AND l.start_ts < ?
         AND ls1.subject_id < ls2.subject_id
       ORDER BY l.start_ts ASC`,
    )
    .all(startTs, endTs) as ConvergenceRow[];
}

export interface SubjectCount {
  id: string;
  kind: string;
  event_count: number;
}

export function listSubjects(
  db: Database,
  opts: { limit?: number; kind?: string; search?: string } = {},
): SubjectCount[] {
  const limit = opts.limit ?? 30;
  const clauses: string[] = [`e.${DISPLAYABLE_EVENT_SQL}`];
  const params: any[] = [];
  if (opts.kind) {
    clauses.push(`es.subject_kind = ?`);
    params.push(opts.kind);
  }
  if (opts.search) {
    clauses.push(`es.subject_id LIKE ?`);
    params.push(`%${opts.search}%`);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const rows = db
    .query(
      `SELECT es.subject_id, es.subject_kind, COUNT(DISTINCT es.event_id) AS n
       FROM event_subjects es
       JOIN raw_events e ON e.id = es.event_id
       ${where}
       GROUP BY es.subject_id, es.subject_kind
       ORDER BY n DESC
       LIMIT ?`,
    )
    .all(...params, limit) as any[];
  return rows.map((r) => ({ id: r.subject_id, kind: r.subject_kind, event_count: r.n }));
}

export interface RawEventRow {
  id: number;
  active?: boolean;       // matches Event.active; undefined for legacy rows where column is NULL
  ts: number;
  source: string;
  type: string;
  payload: any;
  subjects: Subject[];
  references?: string[];
  natural_id: string;
}

/**
 * Shared row-to-RawEventRow mapper. Kept as a module-level helper so
 * `getRawEvents`, `getEventByShortId`, and `getEventByNaturalId` all build
 * the same shape (with subjects denormalized from `event_subjects`).
 */
export function mapRawEventRow(db: Database, r: any): RawEventRow {
  const subjs = db
    .query(
      `SELECT subject_id, subject_kind, subject_role FROM event_subjects WHERE event_id = ?`,
    )
    .all(r.id) as any[];
  return {
    id: r.id,
    active: r.active === null || r.active === undefined ? undefined : Boolean(r.active),
    ts: r.ts,
    source: r.source,
    type: r.type,
    payload: JSON.parse(r.payload),
    subjects: subjs.map((s) => ({
      id: s.subject_id,
      kind: s.subject_kind,
      role: s.subject_role,
    })),
    references: r.references_json ? JSON.parse(r.references_json) : undefined,
    natural_id: r.natural_id,
  };
}

export interface GetRawEventsOpts {
  limit?: number;
  since?: number;
  until?: number;
  source?: string;
  type?: string;
  subject?: string;
  asc?: boolean;
  includeInfrastructure?: boolean;
  /**
   * SQL fragment from `compileRulesToSqlPredicate`. Optional override: when
   * omitted, `getRawEvents` reads `filter_rules` from config and applies them
   * automatically. Pass an explicit fragment only if you need a non-config
   * rule set (e.g. preview a candidate rule before saving). "1=1" disables
   * filtering for that call.
   */
  filterSql?: string;
  /**
   * Escape hatch: skip filter_rules altogether. Use ONLY from debug / admin
   * paths (e.g. `engram find` raw-event inspector, drift detector that needs
   * to find filtered senders by definition). Production narration pipeline
   * MUST NOT set this — user "hide" decisions are global.
   */
  includeFiltered?: boolean;
}

/**
 * Read filter_rules from config and compile to a SQL predicate. Lazy-required
 * so `src/db` doesn't statically depend on `src/config` / `src/events/filter-rules`
 * — those modules import types from each other and historically pulled circular
 * dependencies. Lazy-require breaks the cycle and lets test code stub
 * ENGRAM_CONFIG between calls (loadConfig invalidates its cache on
 * updateConfig).
 *
 * Returns "1=1" (no-op) on any failure — a broken config must NOT take down
 * the read path.
 */
function resolveConfigFilterSql(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadConfig, getFilterRules } = require("../config");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { compileRulesToSqlPredicate } = require("../events/filter-rules");
    return compileRulesToSqlPredicate(getFilterRules(loadConfig()));
  } catch {
    return "1=1";
  }
}

export function getRawEvents(
  db: Database,
  opts: GetRawEventsOpts = {},
): RawEventRow[] {
  const limit = opts.limit ?? 30;
  const clauses: string[] = [];
  const params: any[] = [];
  if (opts.since !== undefined) {
    clauses.push(`e.ts >= ?`);
    params.push(opts.since);
  }
  if (opts.until !== undefined) {
    clauses.push(`e.ts <= ?`);
    params.push(opts.until);
  }
  if (opts.source) {
    clauses.push(`e.source = ?`);
    params.push(opts.source);
  }
  if (opts.type) {
    clauses.push(`e.type = ?`);
    params.push(opts.type);
  }
  if (!opts.includeInfrastructure) {
    clauses.push(`e.${DISPLAYABLE_EVENT_SQL}`);
  }
  // Tombstoned (escape-edit superseded) events are kept for audit only — they
  // never surface on any read path (see src/orchestrator/supersede.ts).
  clauses.push(`(e.superseded IS NULL OR e.superseded = 0)`);
  // Resolve the effective filter fragment:
  //  - includeFiltered:true  → "1=1" (no filtering; debug/admin escape hatch).
  //  - explicit opts.filterSql → use it as-is (callers can preview unsaved rules).
  //  - default → read filter_rules from config. Hide is hide; it applies at the
  //    source so callers never need to know.
  //
  // Lazy-required to break the otherwise circular import:
  //   src/config.ts → src/db (none today, but updateConfig may grow one) and
  //   src/events/filter-rules.ts → src/config (typeof FilterRule) → keeping
  //   the require inside the function keeps module-load order safe regardless.
  const effectiveFilterSql = opts.includeFiltered
    ? "1=1"
    : (opts.filterSql ?? resolveConfigFilterSql());
  if (effectiveFilterSql && effectiveFilterSql !== "1=1") {
    clauses.push(effectiveFilterSql);
  }
  let query = `SELECT e.* FROM raw_events e`;
  if (opts.subject) {
    query += ` JOIN event_subjects s ON s.event_id = e.id`;
    clauses.push(`s.subject_id = ?`);
    params.push(opts.subject);
  }
  if (clauses.length > 0) query += ` WHERE ${clauses.join(" AND ")}`;
  query += ` ORDER BY e.ts ${opts.asc ? "ASC" : "DESC"} LIMIT ?`;
  params.push(limit);

  const rows = db.query(query).all(...params) as any[];
  return rows.map((r) => mapRawEventRow(db, r));
}

/**
 * Display-path wrapper — always excludes infrastructure events. Use from HOME,
 * range, compact-view, any UI that surfaces events to the user/agent. Keeps
 * shape.events consistent with shape.sources (bug #3 from the QA pass).
 */
export function getRawEventsForDisplay(
  db: Database,
  opts: Omit<GetRawEventsOpts, "includeInfrastructure"> = {},
): RawEventRow[] {
  return getRawEvents(db, { ...opts, includeInfrastructure: false });
}

export function getEventIdsForLego(db: Database, lego: Lego, limit: number = 500): string[] {
  return getRawEvents(db, {
    since: lego.start_ts,
    until: lego.end_ts,
    limit,
  })
    .filter(affectsNarration)
    .map(r => r.natural_id);
}

// Real count of displayable events in a lego's time window — uncapped.
// Use for shape.events so it reconciles with shape.sources on large day/week
// legos where event_ids is capped at 500.
export function countDisplayableEventsForLego(db: Database, lego: Lego): number {
  const row = db.query(
    `SELECT COUNT(*) AS n FROM raw_events WHERE ts >= ? AND ts < ? AND ${DISPLAYABLE_EVENT_SQL}`,
  ).get(lego.start_ts, lego.end_ts) as { n: number };
  return row.n;
}

export function dbStats(db: Database): Record<string, number> {
  const q = (sql: string) => (db.query(sql).get() as any).n as number;
  return {
    raw_events: q(`SELECT COUNT(*) AS n FROM raw_events`),
    event_subjects: q(`SELECT COUNT(*) AS n FROM event_subjects`),
    legos: q(`SELECT COUNT(*) AS n FROM legos`),
    sessions: q(`SELECT COUNT(*) AS n FROM legos WHERE grain='session'`),
    days: q(`SELECT COUNT(*) AS n FROM legos WHERE grain='day'`),
    weeks: q(`SELECT COUNT(*) AS n FROM legos WHERE grain='week'`),
  };
}

export function dbCoverage(db: Database): Record<string, { min_ts: number; max_ts: number; count: number }> {
  const rows = db.query(`
    SELECT source, MIN(ts) as min_ts, MAX(ts) as max_ts, COUNT(*) as n
    FROM raw_events
    WHERE ${DISPLAYABLE_EVENT_SQL}
    GROUP BY source ORDER BY n DESC
  `).all() as Array<{ source: string; min_ts: number; max_ts: number; n: number }>;
  const out: Record<string, { min_ts: number; max_ts: number; count: number }> = {};
  for (const r of rows) out[r.source] = { min_ts: r.min_ts, max_ts: r.max_ts, count: r.n };
  return out;
}

/**
 * Day × source matrix over [since, until). Bucketing is JS-side via
 * `dayCoord` so Israel-TZ (or whatever the clock module resolves) stays
 * consistent with the rest of the system — SQLite `date(..., 'localtime')`
 * would key off the server TZ and drift at DST boundaries.
 */
export function dbCoverageByDay(
  db: Database,
  since: number,
  until: number,
): Record<string, Record<string, number>> {
  const rows = db.query(
    `SELECT ts, source FROM raw_events WHERE ts >= ? AND ts < ? AND ${DISPLAYABLE_EVENT_SQL}`,
  ).all(since, until) as Array<{ ts: number; source: string }>;
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    const coord = dayCoord(r.ts);
    if (!out[coord]) out[coord] = {};
    out[coord]![r.source] = (out[coord]![r.source] ?? 0) + 1;
  }
  return out;
}

// =====================
// Short IDs (rowid-based) + event lookups
// =====================

/**
 * Short base-36 render of `raw_events.id` — 1-3 chars for the lifetime of
 * the agent workflow (rowid 1481356 is still only 5 chars). Non-agent
 * sources use this in cite/refs lists so the agent sees `e85` instead of
 * a 40-char sha1 or UUID. Agent notes keep their `n_<id>` id as the
 * user-facing token — content-hashed (sha1 prefix), already short.
 */
export function shortIdOf(row: { id: number }): string {
  return `e${row.id.toString(36)}`;
}

export function parseShortId(s: string): number | null {
  const m = s.match(/^e([0-9a-z]+)$/);
  if (!m) return null;
  const n = parseInt(m[1]!, 36);
  return Number.isNaN(n) ? null : n;
}

export function getEventByShortId(db: Database, shortId: string): RawEventRow | null {
  const id = parseShortId(shortId);
  if (id === null) return null;
  const row = db.query(`SELECT * FROM raw_events WHERE id = ?`).get(id) as any;
  if (!row) return null;
  return mapRawEventRow(db, row);
}

export function getEventByNaturalId(db: Database, natural_id: string): RawEventRow | null {
  const row = db.query(`SELECT * FROM raw_events WHERE natural_id = ?`).get(natural_id) as any;
  if (!row) return null;
  return mapRawEventRow(db, row);
}

export interface PriorNote {
  id: string;       // natural_id (e.g. n_tdshot)
  type: string;     // "decision", "observation", ... (note_ prefix stripped)
  text: string;
  ts: number;
  refs: string[];
}

/**
 * Agent notes whose `references_json` overlaps any event_id within this
 * lego's window. Cheap filter: pull the 50 most recent notes, test refs
 * against the lego's event_ids set in TS. Avoids json_each() quirks with
 * the references_json column.
 */
export function getPriorNotesForLego(db: Database, lego: Lego): PriorNote[] {
  const candidates = db.query(`
    SELECT natural_id, type, payload, ts, references_json
    FROM raw_events
    WHERE source = 'agent'
      AND type LIKE 'note_%'
      AND references_json IS NOT NULL
    ORDER BY ts DESC
    LIMIT 50
  `).all() as Array<{ natural_id: string; type: string; payload: string; ts: number; references_json: string }>;

  if (candidates.length === 0) return [];

  const event_ids = new Set(getEventIdsForLego(db, lego, 10000));

  const out: PriorNote[] = [];
  for (const c of candidates) {
    let refs: string[] = [];
    try {
      refs = JSON.parse(c.references_json);
    } catch {
      continue;
    }
    if (refs.some((r) => event_ids.has(r))) {
      let text = "";
      try {
        const p = JSON.parse(c.payload) as { text?: string };
        text = p.text ?? "";
      } catch {
        // ignore bad payload; still emit the pointer
      }
      out.push({
        id: c.natural_id,
        type: c.type.replace(/^note_/, ""),
        text,
        ts: c.ts,
        refs,
      });
    }
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Agent notes whose `references_json` cites this event's natural_id.
 * Same TS-side filter pattern as getPriorNotesForLego — pulls a 50-note
 * candidate window and tests refs in process.
 */
export function getNotesCitingEvent(db: Database, natural_id: string): PriorNote[] {
  const candidates = db.query(`
    SELECT natural_id, type, payload, ts, references_json
    FROM raw_events
    WHERE source = 'agent'
      AND type LIKE 'note_%'
      AND references_json IS NOT NULL
    ORDER BY ts DESC
    LIMIT 50
  `).all() as Array<{ natural_id: string; type: string; payload: string; ts: number; references_json: string }>;

  if (candidates.length === 0) return [];

  const out: PriorNote[] = [];
  for (const c of candidates) {
    let refs: string[] = [];
    try {
      refs = JSON.parse(c.references_json);
    } catch {
      continue;
    }
    if (refs.includes(natural_id)) {
      let text = "";
      try {
        const p = JSON.parse(c.payload) as { text?: string };
        text = p.text ?? "";
      } catch {
        // ignore
      }
      out.push({
        id: c.natural_id,
        type: c.type.replace(/^note_/, ""),
        text,
        ts: c.ts,
        refs,
      });
    }
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Smallest lego whose window contains ts. Ordered by window size so we
 * prefer atom → session → day → week when the agent drills into an event.
 */
export function getContainerLego(db: Database, ts: number): Lego | undefined {
  const row = db
    .query(
      `SELECT * FROM legos
       WHERE start_ts <= ? AND end_ts >= ?
       ORDER BY (end_ts - start_ts) ASC LIMIT 1`,
    )
    .get(ts, ts) as any;
  return row ? parseLegoRow(row) : undefined;
}
