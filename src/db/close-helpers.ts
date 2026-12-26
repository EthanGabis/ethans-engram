// close-helpers.ts — flip stale 'empty' placeholders to 'dirty' so the replay
// loop picks them up for narration.
//
// Race-safety approach: SERIALIZATION via daemon tick.
// closeStaleWindows and the insertEvent path both run within the same
// synchronous daemon tick body. SQLite's single-writer model ensures only one
// write transaction is active at a time, so no two concurrent writers can
// observe the same 'empty' row. We rely on this rather than CAS updates
// (which would require reading end_ts first and rebinding it) — the added
// complexity yields no real benefit given SQLite's write serialization.
//
// Any daemon caller must keep insertEvent and closeStaleWindows in the same
// synchronous tick scope. Async I/O between them is fine; concurrent writes
// from a second daemon process are not supported (and would be caught by
// SQLite's WAL locking anyway).

import { Database } from "bun:sqlite";
import { INACTIVITY_SEC } from "../grouper/session";

/**
 * Flip sessions that have been inactive past the inactivity window to 'dirty'.
 * A session is considered closed once (now - end_ts) > INACTIVITY_SEC — the
 * same rule used by splitSessions to decide when a session has ended.
 *
 * Returns the number of rows flipped.
 */
export function closeStaleSessions(db: Database, now: number): number {
  const result = db
    .query(
      `UPDATE legos SET state = 'dirty'
       WHERE grain = 'session' AND state = 'empty' AND (? - end_ts) > ?`,
    )
    .run(now, INACTIVITY_SEC);
  return result.changes ?? 0;
}

/**
 * Wrapper: close stale sessions in a single tick pass. Callers in the daemon
 * should invoke this once per tick, in the same synchronous scope as
 * insertEvent (see race-safety note in the file header).
 *
 * Returns the total number of lego rows flipped to 'dirty'.
 */
export function closeStaleWindows(db: Database, now: number): number {
  return closeStaleSessions(db, now);
}
