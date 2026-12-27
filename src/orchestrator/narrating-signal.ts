// Tells the live web UI which lego the model is narrating now.
//
// "Created" and "done" can be read from the lego rows. "Narrating" exists only while the model call
// runs, so it is published separately, in `system_state` under the key "narrating".
//
//   - It is not a `legos.state` value, so a crash cannot leave a lego in a wrong state.
//   - The value is a JSON array of { coord, grain, ts }, where `ts` is the start in unix seconds.
//     The UI ignores entries older than about 30 s, so a missed `clear()` corrects itself.
//   - Only this module writes it, and only the UI reads it.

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
