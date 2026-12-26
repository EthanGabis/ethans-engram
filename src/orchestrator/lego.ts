// Lego CRUD helpers for the orchestrator.
//
// Thin wrappers over SQLite statements. The state-machine and drainer call
// into these instead of inlining SQL — keeps the schema-touching surface in
// one place and makes the state transitions discoverable.

import type { Database } from "bun:sqlite";
import type { Grain } from "./coord";

export interface LegoRow {
  coord: string;
  grain: Grain;
  start_ts: number;
  end_ts: number;
  state: "pending" | "dirty" | "done" | "failed";
  retry_count: number;
  stats: string | null;
  subjects: string | null;
  timeline: string | null;
  content: string | null;
  summary: string | null;
  gap_sec: number | null;
  scope_key: string | null;
  parent_coord: string | null;
  updated_ts: number;
}

// ---------------------------------------------------------------------------
// Create — INSERT a new pending lego placeholder.
// Caller is responsible for serializing the stats JSON.
// ---------------------------------------------------------------------------

export interface CreatePendingArgs {
  coord: string;
  grain: Grain;
  start_ts: number;
  end_ts: number;
  stats?: string | null;
  gap_sec?: number | null;
  scope_key?: string | null;
  /** Optional pointer to the parent lego coord (e.g., the day a cluster
   *  belongs to). When `undefined`, the column is omitted from the INSERT
   *  and SQLite stores NULL by default. When explicitly `null`, NULL is
   *  bound. Phase 3's state-machine will start populating this; for now
   *  the helper just accepts it. */
  parent_coord?: string | null;
}

export function createPending(db: Database, args: CreatePendingArgs): void {
  // Build INSERT dynamically so we only mention parent_coord when the caller
  // explicitly passes it — keeps the wire-format identical for existing
  // callers (Phase 1.5 backwards-compat) while letting Phase 3 callers set it.
  const cols = ["coord", "grain", "start_ts", "end_ts", "state", "retry_count", "stats", "gap_sec", "scope_key", "updated_ts"];
  const placeholders = ["?", "?", "?", "?", "'pending'", "0", "?", "?", "?", "strftime('%s','now')"];
  const params: unknown[] = [
    args.coord,
    args.grain,
    args.start_ts,
    args.end_ts,
    args.stats ?? null,
    args.gap_sec ?? null,
    args.scope_key ?? null,
  ];
  if (args.parent_coord !== undefined) {
    cols.splice(cols.length - 1, 0, "parent_coord");          // before updated_ts
    placeholders.splice(placeholders.length - 1, 0, "?");
    params.push(args.parent_coord);
  }
  db.prepare(`
    INSERT INTO legos (${cols.join(", ")})
    VALUES (${placeholders.join(", ")})
  `).run(...(params as never[]));
}

// ---------------------------------------------------------------------------
// Transition — explicit state moves.
// All return the number of rows affected (0 if the coord didn't exist or
// the state precondition didn't hold).
// ---------------------------------------------------------------------------

/** pending → dirty (window-closure path) OR done → dirty (manual retry path).
 *  Used by closeReadyWindows internally and by `engram retry <coord>` CLI.
 *  Does NOT flip `failed` — those require explicit retry-count reset.
 *  See markLegoDirtyByCoord (state-machine.ts) for the done-only variant
 *  used by retroactivelyActivateThread + propagateUpward. */
export function transitionToDirty(db: Database, coord: string): number {
  const result = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE coord = ? AND state IN ('pending','done')
  `).run(coord);
  return Number(result.changes);
}

/** dirty → done. Used by drainer after successful narration. */
export interface PersistNarrationArgs {
  coord: string;
  content: string;
  summary: string;
  timeline?: string;
  subjects?: string;
  stats?: string;
}

export function persistNarration(db: Database, args: PersistNarrationArgs): number {
  const sets: string[] = ["state = 'done'", "content = ?", "summary = ?", "retry_count = 0", "updated_ts = strftime('%s','now')"];
  const params: unknown[] = [args.content, args.summary];
  if (args.timeline !== undefined) { sets.push("timeline = ?"); params.push(args.timeline); }
  if (args.subjects !== undefined) { sets.push("subjects = ?"); params.push(args.subjects); }
  if (args.stats !== undefined) { sets.push("stats = ?"); params.push(args.stats); }
  params.push(args.coord);
  const result = db.prepare(`UPDATE legos SET ${sets.join(", ")} WHERE coord = ?`).run(...params as never[]);
  return Number(result.changes);
}

/** dirty → failed. Used by drainer after MAX_RETRIES exhausted. */
export function markFailed(db: Database, coord: string): number {
  const result = db.prepare(`
    UPDATE legos
    SET state='failed', updated_ts = strftime('%s','now')
    WHERE coord = ? AND state = 'dirty'
  `).run(coord);
  return Number(result.changes);
}

/** Increment retry_count; used between failed attempts within the budget. */
export function incrementRetryCount(db: Database, coord: string): number {
  const result = db.prepare(`
    UPDATE legos
    SET retry_count = retry_count + 1, updated_ts = strftime('%s','now')
    WHERE coord = ?
  `).run(coord);
  return Number(result.changes);
}

/** Hard-delete a lego row by coord. Used by the singleton-leaves-loose rule
 *  in closeReadyWindows for tick/session containers with <2 atom children.
 *  `lego_subjects` rows referencing the deleted coord cascade automatically
 *  via the FK ON DELETE CASCADE in the schema. */
export function deleteLego(db: Database, coord: string): number {
  const result = db.prepare(`DELETE FROM legos WHERE coord = ?`).run(coord);
  return Number(result.changes);
}

// ---------------------------------------------------------------------------
// Read — query helpers.
// ---------------------------------------------------------------------------

/** Get a single lego by coord. Returns null if not found. */
export function getLegoByCoord(db: Database, coord: string): LegoRow | null {
  const row = db.prepare(`SELECT * FROM legos WHERE coord = ?`).get(coord) as LegoRow | undefined;
  return row ?? null;
}

/** Does a lego with this coord exist? Cheap PRIMARY KEY lookup. */
export function existsLego(db: Database, coord: string): boolean {
  const row = db.prepare(`SELECT 1 FROM legos WHERE coord = ? LIMIT 1`).get(coord);
  return !!row;
}

/** Get all dirty legos of a given grain, oldest first, up to budget.
 *  Secondary sort on coord ASC for deterministic ordering when two legos
 *  share the same start_ts (e.g., disambiguated atoms `A-...T18:04:32` and
 *  `A-...T18:04:32~2`). */
export function getDirtyLegos(db: Database, grain: Grain, budget: number): LegoRow[] {
  return db.prepare(`
    SELECT * FROM legos
    WHERE grain = ? AND state = 'dirty'
    ORDER BY start_ts ASC, coord ASC
    LIMIT ?
  `).all(grain, budget) as LegoRow[];
}

/** Distinct day windows that still have work, oldest-first (catchup day-by-day,
 *  2026-06-03). A day "has work" iff its day lego is dirty OR it has ≥1
 *  non-failed atom in [start,end) that isn't done yet. HARD ORDER BY start_ts
 *  ASC so the catchup loop is chronological — prior-context relies on atoms
 *  narrating oldest-first across day boundaries.
 *
 *  In normal catchup every contributing day's lego is already dirty
 *  (onEventInserted dirties the day per event, closeReadyWindows keeps it
 *  dirty), so the EXISTS clause is belt-and-suspenders — it also covers a day
 *  whose lego somehow isn't dirty but still has unstarted atoms. The day lego
 *  always exists for any day with atoms (onEventInserted creates it), so there
 *  is no "orphan atom with no day lego" path to handle here. */
export function getDirtyDayWindows(db: Database): Array<{ coord: string; start_ts: number; end_ts: number }> {
  return db.prepare(`
    SELECT coord, start_ts, end_ts FROM legos d
    WHERE d.grain='day'
      AND ( d.state='dirty'
            OR EXISTS (SELECT 1 FROM legos a
                       WHERE a.grain='atom' AND a.state IN ('dirty','pending')
                         AND a.start_ts >= d.start_ts AND a.start_ts < d.end_ts) )
    ORDER BY d.start_ts ASC
  `).all() as Array<{ coord: string; start_ts: number; end_ts: number }>;
}

/** The WEEK lego whose span contains this day's start_ts, or null. Weeks are
 *  disjoint so at most one matches. The span test mirrors getCompletedChildren's
 *  week→day membership (drain.ts) — a day belongs to the week whose
 *  [start_ts, end_ts) contains it. Used by the catchup drain to find the week a
 *  just-narrated day belongs to. */
export function getWeekForDayStart(db: Database, dayStartTs: number): LegoRow | null {
  const row = db.prepare(`
    SELECT * FROM legos
    WHERE grain='week' AND start_ts <= ? AND end_ts > ?
    LIMIT 1
  `).get(dayStartTs, dayStartTs) as LegoRow | undefined;
  return row ?? null;
}

/** True iff EVERY day lego in [weekStartTs, weekEndTs) is terminal (done or
 *  failed) — i.e. no day in the week's span is still pending or dirty. The span
 *  matches getCompletedChildren's week→day gather (drain.ts), so "all terminal"
 *  ⇔ "every day this week will roll up has finished narrating (incl. after all
 *  retries)". The catchup drain uses this to narrate a week ONLY once its last
 *  day is done. */
export function weekDaysAllTerminal(db: Database, weekStartTs: number, weekEndTs: number): boolean {
  const row = db.prepare(`
    SELECT COUNT(*) AS n FROM legos
    WHERE grain='day' AND start_ts >= ? AND start_ts < ?
      AND state NOT IN ('done','failed')
  `).get(weekStartTs, weekEndTs) as { n: number };
  return row.n === 0;
}

/** Count dirty legos overall or for a specific grain. */
export function countDirty(db: Database, grain?: Grain): number {
  if (grain) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE state = 'dirty' AND grain = ?`).get(grain) as { n: number };
    return row.n;
  }
  const row = db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE state = 'dirty'`).get() as { n: number };
  return row.n;
}
