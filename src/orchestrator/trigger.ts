// Event-driven triggering for orchestrate().
//
// Two paths fire orchestrate without polling on a clock:
//
//   1. triggerOrchestrate (debounced) — called from insertEvent after an
//      event commits. Resets a 30-second quiet timer. After 30s of silence,
//      orchestrate fires. A separate 5-minute max-wait timer fires
//      regardless, so continuous event streams don't starve narration.
//
//   2. startIdleTimer (interval) — fires every minute. Runs closeReadyWindows
//      (cheap) and triggers a debounced orchestrate if any windows flipped.
//      This catches idle-closed windows where no new events arrive.
//
// Both are module-level state — there's one debounce queue per process.
// Tests can call clearTriggers() to reset between cases.

import type { Database } from "bun:sqlite";
import { closeReadyWindows } from "./state-machine";
import { orchestrate, type OrchestrateOptions } from "./index";
import type { NarrateFn } from "./drain";

// ---------------------------------------------------------------------------
// Timing constants. Exported for tests; production values per v6 spec.
// ---------------------------------------------------------------------------

export const DEBOUNCE_QUIET_MS = 30_000;
export const DEBOUNCE_MAX_WAIT_MS = 300_000;
export const IDLE_CHECK_MS = 60_000;

// ---------------------------------------------------------------------------
// Module-level state. ONE orchestrator per process.
// ---------------------------------------------------------------------------

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
let debounceStartTs: number | null = null;
let isDraining = false;
let dirtyAfterDrain = false;
let catchupInProgress = false;
let idleInterval: ReturnType<typeof setInterval> | null = null;

// Optional overrides for tests — keeps timing tight in unit tests without
// real wall-clock waits.
let DEBOUNCE_QUIET_OVERRIDE: number | null = null;
let DEBOUNCE_MAX_WAIT_OVERRIDE: number | null = null;

/** Test-only: shorten timer durations for fast unit tests. */
export function _setTimingForTest(opts: { quietMs?: number; maxWaitMs?: number }): void {
  DEBOUNCE_QUIET_OVERRIDE = opts.quietMs ?? null;
  DEBOUNCE_MAX_WAIT_OVERRIDE = opts.maxWaitMs ?? null;
}

function quietMs(): number {
  return DEBOUNCE_QUIET_OVERRIDE ?? DEBOUNCE_QUIET_MS;
}
function maxWaitMs(): number {
  return DEBOUNCE_MAX_WAIT_OVERRIDE ?? DEBOUNCE_MAX_WAIT_MS;
}

/**
 * FIX-A: while a `--full` catchup runs, the catchup drives its OWN drain
 * (orchestratorReplay → orchestrate, which bypasses this module). Suppress the
 * live event-trigger so the fetch's inserts can't spawn a SECOND concurrent
 * drain that races the catchup — the empty/out-of-order-days bug.
 * Set in runDaemon's catchup branch, cleared in its `finally`.
 */
export function setCatchupInProgress(v: boolean): void {
  catchupInProgress = v;
}

// ---------------------------------------------------------------------------
// triggerOrchestrate — called from insertEvent path.
//
// Behavior:
//   - First call in a window: starts both quiet (30s) and max-wait (5min) timers
//   - Subsequent calls before either fires: RESET the quiet timer (max-wait untouched)
//   - If isDraining: set dirtyAfterDrain flag instead (drain's finally block re-triggers)
//   - When either timer fires: clear both, run orchestrate
// ---------------------------------------------------------------------------

export function triggerOrchestrate(
  db: Database,
  narrate: NarrateFn,
  opts: OrchestrateOptions = {},
): void {
  // FIX-A: never arm a live drain during a --full catchup (see setCatchupInProgress).
  if (catchupInProgress) return;

  // Mark "events arrived during active drain"; drain's completion handler re-triggers
  if (isDraining) {
    dirtyAfterDrain = true;
    return;
  }

  const now = Date.now();

  // First event in this debounce window — start both timers
  if (debounceStartTs === null) {
    debounceStartTs = now;
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    maxWaitTimer = setTimeout(() => fireOrchestrate(db, narrate, opts, "max-wait"), maxWaitMs());
  }

  // Reset quiet timer on every event arrival
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => fireOrchestrate(db, narrate, opts, "quiet"), quietMs());
}

async function fireOrchestrate(
  db: Database,
  narrate: NarrateFn,
  opts: OrchestrateOptions,
  _reason: "quiet" | "max-wait",
): Promise<void> {
  // Clear both timers atomically — the OTHER one might fire while we're draining
  if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
  debounceStartTs = null;

  // FIX-A: a timer armed BEFORE the catchup started could still fire mid-catchup;
  // this is the airtight chokepoint — every drain path funnels through here.
  if (catchupInProgress) return;
  if (isDraining) return;  // safety belt; another fire-path won
  isDraining = true;
  try {
    await orchestrate(db, narrate, Date.now() / 1000, opts);
  } finally {
    isDraining = false;
    // TOCTOU-safe pattern: read+reset BEFORE checking, so events arriving during
    // the reset window aren't lost (they set dirtyAfterDrain=true again, but
    // triggerOrchestrate will see isDraining=false and start a fresh debounce
    // window — no re-trigger needed from this side).
    const wereDirty = dirtyAfterDrain;
    dirtyAfterDrain = false;
    if (wereDirty) {
      triggerOrchestrate(db, narrate, opts);
    }
  }
}

// ---------------------------------------------------------------------------
// startIdleTimer — periodic closeReadyWindows + maybe-trigger.
//
// Runs every IDLE_CHECK_MS (1 min in production). If any windows flipped
// pending → dirty as a result of `closeReadyWindows`, kicks a debounced
// orchestrate. If nothing flipped, no orchestrate is queued (no LLM cost).
// ---------------------------------------------------------------------------

export function startIdleTimer(
  db: Database,
  narrate: NarrateFn,
  opts: OrchestrateOptions = {},
  intervalMs: number = IDLE_CHECK_MS,
): ReturnType<typeof setInterval> {
  if (idleInterval) clearInterval(idleInterval);
  idleInterval = setInterval(() => {
    const flipped = closeReadyWindows(db, Date.now() / 1000);
    if (flipped.length > 0) {
      triggerOrchestrate(db, narrate, opts);
    }
  }, intervalMs);
  return idleInterval;
}

// ---------------------------------------------------------------------------
// clearTriggers — wipe all module-level state. Called from SIGTERM handler
// in scripts/daemon.ts. Also used by tests to reset between cases.
//
// Cannot abort in-flight drain. SIGTERM handler should expect a half-completed
// orchestrate if shutdown happens mid-drain; the next startup picks up
// any uncommitted dirty legos via the standard triggerOrchestrate path.
// ---------------------------------------------------------------------------

export function clearTriggers(): void {
  if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
  if (idleInterval) { clearInterval(idleInterval); idleInterval = null; }
  debounceStartTs = null;
  dirtyAfterDrain = false;
  // Don't touch isDraining — let the in-flight drain finish naturally
}

/** Test-only: peek at internal state. */
export function _stateForTest(): { hasPendingTimer: boolean; hasMaxWaitTimer: boolean; isDraining: boolean; dirtyAfterDrain: boolean } {
  return {
    hasPendingTimer: pendingTimer !== null,
    hasMaxWaitTimer: maxWaitTimer !== null,
    isDraining,
    dirtyAfterDrain,
  };
}
