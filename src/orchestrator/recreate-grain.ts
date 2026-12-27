// Rebuild one grain and its parents from raw_events under the current rules.
//
// Needed when a rule changes the boundaries of a grain (MAX_SESSION_SEC, ATOM_RULES gap_sec,
// INACTIVITY_SEC). Marking a lego dirty only narrates it again with the same start_ts and end_ts. A
// full rehydrate rebuilds every grain and narrates atoms again that did not change.
//
// Steps:
//   1. Delete the legos of the grain and of all its parents in the window.
//   2. Call onEventInserted for each raw event in the window.
//   3. Atoms that were not deleted are not created again, because onEventInserted finds the
//      event.id in their event_ids.
//   4. The next drain narrates the new placeholders; the caller runs orchestrate().
//
// Known limitation: onEventInserted also marks days and weeks dirty whose boundaries did not change,
// so more is narrated than needed.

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
 * Atoms below the target grain are kept: the idempotency check in onEventInserted does not add them
 * again when raw_events are walked.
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
