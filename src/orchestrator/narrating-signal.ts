// Live-watch "narrating" signal (catchup day-by-day, R5, 2026-06-03).
//
// Publishes an out-of-band pointer to the `system_state` table telling the live
// web UI WHICH lego the local model is narrating RIGHT NOW. This is the only
// piece of the star-forming lifecycle (created → narrating → done) that lives
// nowhere else in the DB: "created" is a pending/dirty lego row, "done" is
// state='done' + updated_ts, but "narrating" is purely transient and must be
// published WHILE the LLM call is in flight.
//
// Design (the lightest touch):
//   - NOT a new `legos.state` value — no schema change, no migration, no
//     touching the state-transition sites, and a crash can't strand a node in a
//     bogus state.
//   - The signal lives in `system_state` under key "narrating" as a JSON ARRAY
//     (so >1 concurrent narration is representable; today it is length 0 or 1).
//   - Each entry: { coord, grain, ts } where `ts` = unix seconds at start. The
//     UI drops any entry older than ~30s, so a crash that skips `clear()`
//     self-heals (webui-api.ts:169-196 already does this).
//   - This module is the only WRITE side; the UI is the only read side.

import type { Database } from "bun:sqlite";
import { setState } from "../db";

/** The system_state key the UI polls (src/render/webui-api.ts). */
const NARRATING_KEY = "narrating";
/** The idle / nothing-narrating value. */
const IDLE_VALUE = "[]";

/** What the narrator wrapper invokes around each physical narration. */
export interface NarratingSignal {
  /** Publish that `coord` (a lego coord of `grain`) is narrating right now. */
  set(coord: string, grain: string): void;
  /** Publish idle ('[]'). Call in a `finally` so a throw / early-return / parse
   *  failure still clears the pointer. */
  clear(): void;
}

/**
 * Build a "narrating" signal bound to one db. Pass into
 * `createNarratorWrapper({ signal })`; the wrapper calls `set(coord, grain)`
 * immediately before each narration and `clear()` in a `finally`.
 */
export function makeNarratingSignal(db: Database): NarratingSignal {
  return {
    set(coord: string, grain: string): void {
      setState(
        db,
        NARRATING_KEY,
        JSON.stringify([{ coord, grain, ts: Math.floor(Date.now() / 1000) }]),
      );
    },
    clear(): void {
      setState(db, NARRATING_KEY, IDLE_VALUE);
    },
  };
}

/**
 * Reset the signal to idle ('[]'). Call once on daemon boot to clear anything a
 * previous crash left stranded under the "narrating" key.
 */
export function clearNarrating(db: Database): void {
  setState(db, NARRATING_KEY, IDLE_VALUE);
}
