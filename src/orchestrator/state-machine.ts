// State-machine maintenance for the orchestrator.
//
// Three concerns live here:
//   - onEventInserted: when a new raw event lands, ensure all placeholder
//     legos exist with correct boundaries (called from insertEvent, inside
//     the outer write transaction).
//   - closeReadyWindows: transition pending → dirty for windows whose
//     boundary has passed. Called on the daemon's idle timer.
//   - propagateUpward: after a child narrates, mark the parent dirty.
//
// All functions are SYNCHRONOUS and require the caller's active SQLite write
// transaction for atomicity. They do not start their own transactions.

import type { Database } from "bun:sqlite";
import type { Event } from "../types";
import { ATOM_RULES, readScopePath } from "../grouper/atom-rules";
import { INACTIVITY_SEC } from "../grouper/session";
import { dateStrOf, sundayDateOf, tsAtLocalMidnight } from "../clock";
import { serializeCoord, disambiguate, type Grain } from "./coord";
import { createPending, deleteLego, existsLego } from "./lego";

// ---------------------------------------------------------------------------
// markLegoDirtyByCoord — UPDATE state='dirty' for a coord that's currently
// 'done'. Used to invalidate a narrated lego (e.g., after a child changes,
// or via retroactivelyActivateThread). Does NOT flip 'pending' — pending
// placeholders only transition via closeReadyWindows. Returns true if flipped.
// ---------------------------------------------------------------------------

export function markLegoDirtyByCoord(db: Database, coord: string): boolean {
  const result = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE coord = ? AND state = 'done'
  `).run(coord);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// markContainerDirty — flip a CONTAINER (day/week) pending|done → dirty so an
// in-progress window re-narrates as its children complete. Unlike
// markLegoDirtyByCoord (done-only), this transitions pending too. Atoms are
// excluded — they keep gap-close semantics via closeReadyWindows. Returns true
// if a row flipped.
// ---------------------------------------------------------------------------

export function markContainerDirty(db: Database, coord: string): boolean {
  const result = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE coord = ? AND grain IN ('day','week') AND state IN ('pending','done')
  `).run(coord);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// closeReadyWindows — flip pending → dirty for legos whose window has passed.
//
// Per-grain rules:
//   atom:    end_ts + gap_sec < asOf       (uses index legos_pending_atom_by_close)
//   tick:    end_ts <= asOf                (uses index legos_pending_by_end_ts)
//   session: end_ts + INACTIVITY_SEC < asOf  (uses index legos_pending_by_end_ts)
//   day:     end_ts <= asOf                (calendar boundary already at end_ts)
//   week:    end_ts <= asOf                (calendar boundary already at end_ts)
//
// Returns coords of all flipped rows.
// ---------------------------------------------------------------------------

// INACTIVITY_SEC is imported from src/grouper/session.ts as the single source
// of truth (45 minutes, spec-aligned 2026-05-22). Don't redeclare locally —
// that's how v4's "30 minutes" bug snuck in.

export function closeReadyWindows(db: Database, asOf: number): string[] {
  const flipped: string[] = [];

  // Atoms — gap-based closure
  const atomRows = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE state='pending' AND grain='atom'
      AND end_ts + gap_sec < ?
    RETURNING coord
  `).all(asOf) as { coord: string }[];
  flipped.push(...atomRows.map((r) => r.coord));

  // Sessions — inactivity boundary. Singleton-leaves-loose rule.
  const sessionReady = db.prepare(`
    SELECT coord, start_ts, end_ts FROM legos
    WHERE state='pending' AND grain='session'
      AND end_ts + ? < ?
  `).all(INACTIVITY_SEC, asOf) as { coord: string; start_ts: number; end_ts: number }[];
  for (const s of sessionReady) {
    // Session end_ts is INCLUSIVE (last event's ts, see ensureSessionForEvent),
    // unlike tick end_ts which is exclusive. Use <= for the upper bound so a
    // single-event session (start_ts == end_ts) still finds its lone atom.
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM legos
      WHERE grain='atom' AND start_ts >= ? AND start_ts <= ?
    `).get(s.start_ts, s.end_ts) as { n: number };
    if (row.n < 2) {
      deleteLego(db, s.coord);
    } else {
      db.prepare(`
        UPDATE legos
        SET state='dirty', updated_ts = strftime('%s','now')
        WHERE coord = ? AND state = 'pending'
      `).run(s.coord);
      flipped.push(s.coord);
    }
  }

  // Days — calendar boundary (end_ts is already next-day midnight)
  const dayRows = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE state='pending' AND grain='day'
      AND end_ts <= ?
    RETURNING coord
  `).all(asOf) as { coord: string }[];
  flipped.push(...dayRows.map((r) => r.coord));

  // Weeks — calendar boundary (end_ts is already next Sunday's midnight)
  const weekRows = db.prepare(`
    UPDATE legos
    SET state='dirty', updated_ts = strftime('%s','now')
    WHERE state='pending' AND grain='week'
      AND end_ts <= ?
    RETURNING coord
  `).all(asOf) as { coord: string }[];
  flipped.push(...weekRows.map((r) => r.coord));

  return flipped;
}

// ---------------------------------------------------------------------------
// propagateUpward — cascade dirty from a just-narrated lego to its parent.
//
// Parent resolution:
//   atom    → tick     (parent coord computable from tickStart(start_ts))
//   tick    → session  (sessions are inactivity-delimited — must query by window)
//   session → day      (parent coord computable from dayStart)
//   day     → week     (parent coord computable from weekStart)
//   week    → (no parent)
//
// For computable parents, we verify the parent lego exists before marking
// dirty — orphan parents (missing because onEventInserted didn't create them)
// log a warning and skip propagation, NOT throw.
// ---------------------------------------------------------------------------

export function propagateUpward(db: Database, lego: { coord: string; grain: Grain; start_ts: number; end_ts: number; parent_coord?: string | null }): void {
  switch (lego.grain) {
    case "atom": {
      if (lego.parent_coord) {
        markContainerDirty(db, lego.parent_coord);
      }
      break;
    }
    case "session": {
      if (lego.parent_coord) {
        markContainerDirty(db, lego.parent_coord);
      }
      break;
    }
    case "day": {
      const weekSundayDate = sundayDateOf(lego.start_ts);
      const weekMidnight = tsAtLocalMidnight(weekSundayDate);
      const weekCoord = serializeCoord("week", weekMidnight);
      if (existsLego(db, weekCoord)) {
        markContainerDirty(db, weekCoord);
      } else {
        console.warn(`[propagateUpward] orphan day ${lego.coord} — week ${weekCoord} not found`);
      }
      break;
    }
    case "week":
      break;  // top of hierarchy
  }
}

// ---------------------------------------------------------------------------
// onEventInserted — main entry point.
//
// Called from insertEvent AFTER the raw event has been committed and AFTER
// any same-transaction mutations (e.g., gmail's retroactivelyActivateThread).
// MUST be called from within the caller's active write transaction.
//
// Behavior per covering window:
//   - pending exists:  extend boundaries / append child / update stats
//   - done exists:     mark dirty (re-narrate with new event in context)
//   - dirty exists:    just update child list (will re-narrate next pass)
//   - failed exists:   leave failed (don't auto-retry on event arrival)
//   - no lego exists:  create new pending placeholder
//
// Returns coords of all affected legos.
// ---------------------------------------------------------------------------

export function onEventInserted(db: Database, event: Event): string[] {
  const affected: string[] = [];

  // 1. Atom — uses atom-rules for scope_key + gap_sec
  const atomCoord = ensurePendingAtomForEvent(db, event);
  if (atomCoord) affected.push(atomCoord);

  // 2. Day — calendar-aligned (local midnight to local midnight)
  const dayMidnight = tsAtLocalMidnight(dateStrOf(event.ts));
  const dayCoord = serializeCoord("day", dayMidnight);
  ensurePlaceholder(db, {
    coord: dayCoord,
    grain: "day",
    start_ts: dayMidnight,
    end_ts: dayMidnight + 86400,
  });
  affected.push(dayCoord);
  // NOTE: the day is NOT dirtied per-event. It re-narrates via propagateUpward
  // when a child ATOM completes (markContainerDirty flips the open day dirty).

  // 5. Week — Sunday-of-week to next Sunday
  const weekSundayDate = sundayDateOf(event.ts);
  const weekMidnight = tsAtLocalMidnight(weekSundayDate);
  const weekCoord = serializeCoord("week", weekMidnight);
  ensurePlaceholder(db, {
    coord: weekCoord,
    grain: "week",
    start_ts: weekMidnight,
    end_ts: weekMidnight + 7 * 86400,
  });
  affected.push(weekCoord);
  // NOTE: the week is NOT dirtied per-event. It re-narrates via propagateUpward
  // when a child DAY completes (markContainerDirty flips the open week dirty).

  return affected;
}

// ---------------------------------------------------------------------------
// ensurePendingAtomForEvent — atom matching + extension + creation.
//
// For 'gap'-kind sources: search for an existing pending atom in the same
// scope whose gap hasn't been exceeded. If found, extend it (UPDATE end_ts
// + append to event_ids). If not, create a new pending atom.
//
// For 'atomic'-kind sources (git/calendar/agent): always create a new atom
// (no merging by design).
//
// Returns the atom coord, or null if the source has no atom rule (shouldn't
// happen in production but defensive).
// ---------------------------------------------------------------------------

function ensurePendingAtomForEvent(db: Database, event: Event): string | null {
  const rule = ATOM_RULES[event.source];
  if (!rule) return null;

  // Synthetic events without an id can't be tracked in event_ids — refuse
  // entry (matches production detectAtoms behavior at src/grouper/atom.ts:46
  // which throws on missing event.id).
  if (event.id === undefined) {
    throw new Error(`onEventInserted: event has no id (source=${event.source}, type=${event.type}) — cannot persist atom event_ids`);
  }

  // IDEMPOTENCY: if any existing atom (in ANY state) already includes this
  // event.id in its event_ids list, the event is already covered — return
  // that atom's coord and skip creation. This is the fix for the 2026-05-26
  // rehydrate duplication bug (task #25). Without this check, re-walking
  // raw_events through onEventInserted creates ~520 duplicate pending atoms
  // for the same source events that 'done' atoms already cover (the prior
  // pending-only scope lookup at line ~293 doesn't see done atoms).
  //
  // event.id is the raw_events.id (globally unique INTEGER PRIMARY KEY),
  // so this check is correct across all sources/scopes — no scope filter
  // needed. The query uses JSON1's json_each to walk the event_ids array
  // inside stats. Cost: O(N_atoms × avg_events_per_atom) per check; for a
  // typical 500-atom DB this is sub-millisecond.
  const covered = db.prepare(`
    SELECT l.coord FROM legos l, json_each(json_extract(l.stats, '$.event_ids')) ev
    WHERE l.grain='atom' AND ev.value = ?
    LIMIT 1
  `).get(event.id) as { coord: string } | undefined;
  if (covered) {
    return covered.coord;
  }

  // Compute scope_key (null for atomic-kind or events with no scope)
  let scopeKey: string | null = null;
  if (rule.kind === "gap" && rule.scopePath) {
    const raw = readScopePath(event as unknown as Record<string, unknown>, rule.scopePath);
    scopeKey = raw ?? null;
  }
  const scope = scopeKey === null ? null : `${event.source}|${scopeKey}`;
  const gapSec = rule.kind === "gap" ? rule.gapSec : 0;

  // For 'gap' kind WITH scope_key: try to extend existing pending atom.
  // Enforces production's maxEvents + freshStartTypes rules from
  // src/grouper/atom.ts:82-98 — without these, dense agent orchestration
  // turns produce 40+ event atoms that blow LLM timeouts.
  if (rule.kind === "gap" && scope !== null) {
    const existing = db.prepare(`
      SELECT coord, end_ts, stats FROM legos
      WHERE state='pending' AND grain='atom'
        AND scope_key = ?
        AND end_ts + gap_sec >= ?
      ORDER BY end_ts DESC LIMIT 1
    `).get(scope, event.ts) as { coord: string; end_ts: number; stats: string | null } | undefined;
    if (existing) {
      // freshStartTypes rule: certain event types ALWAYS start a new atom
      // (e.g., claude user_said splits agent-orchestration turns)
      const isFreshStart = rule.freshStartTypes?.includes(event.type) ?? false;

      // maxEvents cap: don't grow atoms past the per-source cap
      const eventCount = existing.stats
        ? (JSON.parse(existing.stats).event_ids?.length ?? 0)
        : 0;
      const atCap = rule.maxEvents !== undefined && eventCount >= rule.maxEvents;

      if (!isFreshStart && !atCap) {
        db.prepare(`
          UPDATE legos
          SET end_ts = ?,
              stats = json_set(stats, '$.event_ids',
                              json_insert(json_extract(stats, '$.event_ids'), '$[#]', ?)),
              updated_ts = strftime('%s','now')
          WHERE coord = ?
        `).run(Math.max(existing.end_ts, event.ts), event.id, existing.coord);
        return existing.coord;
      }
      // Falls through to create a new atom when freshStart or cap hit.
    }
  }

  // Create new pending atom.
  //
  // parent_coord: under the fractal-clustering rollout, atoms hang directly
  // off the day lego (clusters replace ticks/sessions). We populate
  // parent_coord regardless of FRACTAL_CLUSTERS — it's a harmless metadata
  // field in legacy mode (tick/session legos still form and own the atom in
  // narration paths) and the correct parent under the new pipeline.
  const dayParentCoord = serializeCoord("day", tsAtLocalMidnight(dateStrOf(event.ts)));
  const coord = disambiguate(db, serializeCoord("atom", event.ts));
  createPending(db, {
    coord,
    grain: "atom",
    start_ts: event.ts,
    end_ts: event.ts,
    gap_sec: gapSec,
    scope_key: scope,
    parent_coord: dayParentCoord,
    stats: JSON.stringify({ event_ids: [event.id] }),
  });
  return coord;
}

// ---------------------------------------------------------------------------
// ensurePlaceholder — generic upsert-or-extend for tick/day/week.
//
// These grains have computable coords (from start_ts) so we don't need
// scope-based lookup. Just INSERT IF NOT EXISTS the placeholder.
// ---------------------------------------------------------------------------

interface PlaceholderArgs {
  coord: string;
  grain: Grain;
  start_ts: number;
  end_ts: number;
}

function ensurePlaceholder(db: Database, args: PlaceholderArgs): void {
  if (existsLego(db, args.coord)) return;
  createPending(db, args);
}
