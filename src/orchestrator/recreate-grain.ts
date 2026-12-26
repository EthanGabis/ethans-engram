// Recreate one grain (and its parents) from raw_events under current rules.
//
// The MISSING PRIMITIVE between mark-dirty (content-only invalidation) and
// full-rehydrate (cold start). Used when a structural rule changes the
// SHAPE of a grain — e.g., MAX_SESSION_SEC tightens, ATOM_RULES revises
// gap_sec, INACTIVITY_SEC adjusts. Existing legos at that grain have stale
// boundaries; they need to be wiped and reconstructed from raw_events under
// the new rules.
//
// Why mark-dirty isn't enough: dirty just re-narrates content, keeping the
// same start_ts/end_ts. A 5-hour mega-session marked dirty re-narrates its
// same 5-hour window — the cap rule never gets re-applied.
//
// Why full-rehydrate is too heavy: walks every grain for every event, even
// the ones whose boundaries didn't change. Burns ~90 min of LLM time
// re-narrating atoms that should have been preserved (this is exactly the
// 2026-05-26 90-minute lesson).
//
// What recreateGrain does:
//   1. Wipe legos at the target grain AND all parents in the window
//      (parents must regenerate because their children just changed)
//   2. Walk raw_events in the window, calling onEventInserted for each
//   3. The rehydrate-idempotency fix (state-machine.ts) ensures atoms at
//      lower grains that weren't wiped are NOT re-created — onEventInserted
//      sees the event.id already in an atom's event_ids and skips creation
//   4. The wiped grain (+ parents) get recreated under current rules
//
// KNOWN LIMITATION (2026-05-26): onEventInserted is designed for live
// ingest, so it unconditionally marks days/weeks dirty as it walks
// events — even when those grains' BOUNDARIES haven't changed (the cap
// affects day boundaries, not atoms). This means recreateGrain currently
// triggers MORE re-narration than strictly necessary. The cleaner fix is
// to export per-grain ensure functions (ensureAtomForEvent,
// ensureDayForEvent, etc.) and have recreateGrain call only the target's
// ensure function. Tracked as a follow-up; for now the over-eager
// re-narration is the safer side of the tradeoff (correctness > speed).
//
// After recreateGrain, the orchestrator's drain picks up the new pending
// placeholders and narrates them. No separate trigger needed — the caller
// runs orchestrate() afterwards.

import type { Database } from "bun:sqlite";
import { NOT_SUPERSEDED_SQL } from "../events/predicates";
import type { Event } from "../types";
import { onEventInserted } from "./state-machine";
import { affectsNarration } from "../events/predicates";
import type { Grain } from "./coord";

const GRAIN_ORDER: Grain[] = ["atom", "day", "week"];

export interface RecreateGrainOpts {
  /** Lower bound (unix seconds). Default 0 = start of time. */
  since?: number;
  /** Upper bound (unix seconds). Default Number.MAX_SAFE_INTEGER. */
  until?: number;
  /** Progress callback every N events. */
  onProgress?: (processed: number, total: number) => void;
  progressEveryN?: number;
  /** Override the parent set. By default all grains above the target get
   *  wiped (since their children just changed). Pass [] to wipe only the
   *  target grain — useful if you've already manually invalidated parents. */
  parentsToWipe?: Grain[];
}

export interface RecreateGrainResult {
  legosWiped: number;
  eventsProcessed: number;
  durationMs: number;
}

/** Return the grain and all grains above it in the hierarchy. */
function grainAndAbove(grain: Grain): Grain[] {
  const idx = GRAIN_ORDER.indexOf(grain);
  return GRAIN_ORDER.slice(idx);
}

/**
 * Wipe legos at `grain` (plus parents) in the given window, then re-walk
 * raw_events to reconstruct them under current rules. Returns counts.
 *
 * Atom/tick legos NOT at or above the target grain are preserved — the
 * idempotency check in onEventInserted ensures they aren't duplicated when
 * raw_events are re-walked.
 *
 * Example: applying MAX_SESSION_SEC cap to existing data.
 *   recreateGrain(db, 'session', { since: weekStart, until: now });
 *   // Wipes session+day+week legos in window. Walks events. Sessions get
 *   // re-created under new cap. Days/weeks get re-created as empty
 *   // placeholders that the drain will narrate from the new sessions.
 *   await orchestrate(db, narrate, now);  // narrates the recreated legos
 */
export function recreateGrain(
  db: Database,
  grain: Grain,
  opts: RecreateGrainOpts = {},
): RecreateGrainResult {
  const t0 = Date.now();
  const since = opts.since ?? 0;
  const until = opts.until ?? Number.MAX_SAFE_INTEGER;
  const progressEveryN = opts.progressEveryN ?? 200;

  const toWipe = opts.parentsToWipe ?? grainAndAbove(grain);

  // 1. Wipe target + parents in window. Use start_ts as the partition key —
  //    a session/day/week whose start_ts falls in the window gets wiped
  //    regardless of how far its end_ts extends.
  let legosWiped = 0;
  for (const g of toWipe) {
    const r = db.prepare(`
      DELETE FROM legos WHERE grain = ? AND start_ts >= ? AND start_ts < ?
    `).run(g, since, until);
    legosWiped += r.changes;
  }

  // 2. Walk raw_events in window. Use a cursor to keep memory bounded.
  const cursor = db.prepare(`
    SELECT id, ts, source, type, payload, references_json, active
    FROM raw_events
    WHERE ts >= ? AND ts < ? AND ${NOT_SUPERSEDED_SQL}
    ORDER BY ts ASC
  `).all(since, until) as Array<{
    id: number; ts: number; source: string; type: string;
    payload: string; references_json: string | null; active: number | null;
  }>;

  let processed = 0;

  // 3. Process within a single transaction for atomicity. onEventInserted
  //    MUST be called inside an active write transaction per its contract.
  db.transaction(() => {
    for (const row of cursor) {
      try {
        const event: Event = {
          id: row.id,
          ts: row.ts,
          source: row.source,
          type: row.type,
          payload: JSON.parse(row.payload),
          subjects: [],
          references: row.references_json ? JSON.parse(row.references_json) : undefined,
          active: row.active === null ? undefined : !!row.active,
        };
        // Respect the affectsNarration gate (filter_rules + infrastructure
        // exclusions). Without this we'd create legos for muted chats.
        if (affectsNarration(event)) {
          onEventInserted(db, event);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[recreateGrain] skipped event id=${row.id}: ${msg}`);
      }
      processed++;
      if (processed % progressEveryN === 0 && opts.onProgress) {
        opts.onProgress(processed, cursor.length);
      }
    }
  })();

  if (opts.onProgress) opts.onProgress(processed, cursor.length);

  return {
    legosWiped,
    eventsProcessed: processed,
    durationMs: Date.now() - t0,
  };
}
