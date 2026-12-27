// Starts orchestrate() after new events, with ENGRAM_ORCHESTRATOR=1.
//
// triggerOrchestrate waits until 30 seconds pass without a new event, and 5 minutes at most, so a
// burst becomes one drain and a steady stream still gets narrated.
//
// The state is per process. Tests call clearTriggers() to reset it.

import type { Database } from "bun:sqlite";
import { orchestrate, type OrchestrateOptions } from "./index";
import type { NarrateFn } from "./drain";

// ---------------------------------------------------------------------------
// Timing constants. Exported for tests.
// ---------------------------------------------------------------------------

export const DEBOUNCE_QUIET_MS = 30_000;
export const DEBOUNCE_MAX_WAIT_MS = 300_000;

// ---------------------------------------------------------------------------
// Module-level state. ONE orchestrator per process.
// ---------------------------------------------------------------------------

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
let debounceStartTs: number | null = null;
let isDraining = false;
let dirtyAfterDrain = false;
let catchupInProgress = false;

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
 * While a catchup runs, it drives its own drain. Switch the live trigger off for that time, so the
 * events of the fetch cannot start a second drain that narrates days out of order. runDaemon sets
 * this and clears it in a `finally`.
 */
export function setCatchupInProgress(v: boolean): void {
  catchupInProgress = v;
}

// ---------------------------------------------------------------------------
// triggerOrchestrate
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
  // Never start a live drain during a catchup.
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

  // A timer that was set before the catchup can still fire during it. Every drain goes through
  // this function, so the check here is enough.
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
