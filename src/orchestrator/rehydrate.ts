// Rehydrate — populate orchestrator state from existing raw_events.
//
// When the new DB is bootstrapped, raw_events are copied forward but no
// legos exist yet (legos are derived; will be regenerated from raw_events).
// Rehydrate iterates raw_events in chronological order and calls
// onEventInserted for each, building up the full lego state machine.
//
// Used at FIRST STARTUP after bootstrap. Subsequent daemon runs call
// onEventInserted incrementally from insertEvent per the production flow.

import type { Database } from "bun:sqlite";
import { NOT_SUPERSEDED_SQL } from "../events/predicates";
import type { Event } from "../types";
import { onEventInserted } from "./state-machine";
import { affectsNarration } from "../events/predicates";

export interface RehydrateOptions {
  /** Optional time window — only rehydrate events in [since, until]. */
  since?: number;
  until?: number;
  /** Optional progress callback every N events. */
  onProgress?: (processed: number, total: number) => void;
  progressEveryN?: number;
}

export interface RehydrateResult {
  eventsProcessed: number;
  legosCreated: number;
  durationMs: number;
}

/** Walk raw_events in ts order and call onEventInserted for each. Runs
 *  inside ONE transaction for speed — the entire rehydrate is atomic.
 *  Skip events that are missing required fields (defensive). */
export function rehydrate(db: Database, opts: RehydrateOptions = {}): RehydrateResult {
  const t0 = Date.now();
  const sinceClause = opts.since !== undefined ? "AND ts >= ?" : "";
  const untilClause = opts.until !== undefined ? "AND ts <= ?" : "";
  const args: number[] = [];
  if (opts.since !== undefined) args.push(opts.since);
  if (opts.until !== undefined) args.push(opts.until);

  const totalRow = db.prepare(
    `SELECT COUNT(*) AS n FROM raw_events WHERE ${NOT_SUPERSEDED_SQL} ${sinceClause} ${untilClause}`
  ).get(...args) as { n: number };
  const total = totalRow.n;

  let processed = 0;
  const legosCreatedSet = new Set<string>();
  const progressEveryN = opts.progressEveryN ?? 1000;

  // Iterate raw events in chronological order — onEventInserted's atom
  // matching logic depends on seeing events in order to correctly extend
  // pending atoms. Subjects live in event_subjects (join table); for atom
  // matching we don't need them — atom-rules only look at payload.scopePath.
  const cursor = db.query(
    `SELECT id, ts, source, type, payload, references_json, active
     FROM raw_events WHERE ${NOT_SUPERSEDED_SQL} ${sinceClause} ${untilClause}
     ORDER BY ts ASC, id ASC`
  ).iterate(...args) as IterableIterator<{
    id: number; ts: number; source: string; type: string;
    payload: string; references_json: string | null; active: number | null;
  }>;

  db.transaction(() => {
    for (const row of cursor) {
      try {
        const event: Event = {
          id: row.id,
          ts: row.ts,
          source: row.source,
          type: row.type,
          payload: JSON.parse(row.payload),
          subjects: [],  // not needed for atom matching; production fills in event_subjects table
          references: row.references_json ? JSON.parse(row.references_json) : undefined,
          active: row.active === null ? undefined : !!row.active,
        };
        // Respect the same affectsNarration gate the live insertEvent path uses
        // (src/db/index.ts:632). Without this, rehydrate would create lego
        // placeholders for muted/filtered chats — those would later narrate
        // to empty content. See feedback on 2026-05-25 for the full root cause.
        if (affectsNarration(event)) {
          const affected = onEventInserted(db, event);
          for (const coord of affected) legosCreatedSet.add(coord);
        }
      } catch (err) {
        // Skip malformed events; don't let one bad row halt rehydrate.
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[rehydrate] skipped event id=${row.id}: ${msg}`);
      }
      processed++;
      if (processed % progressEveryN === 0) {
        opts.onProgress?.(processed, total);
      }
    }
  })();

  return {
    eventsProcessed: processed,
    legosCreated: legosCreatedSet.size,
    durationMs: Date.now() - t0,
  };
}
