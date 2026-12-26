// Orchestrator entry point.
//
// orchestrate(db, narrate, asOf) is THE function the daemon calls every tick
// (via triggerOrchestrate's debounce + idle timer) and the CLI calls for
// catchup. Same call shape; only the volume of work and the asOf value
// differ between live mode and catchup.
//
// Composition:
//   1. Hydrate identity + userContext (once per call)
//   2. closeReadyWindows(asOf) — flips pending → dirty for ready windows
//   3. Early return if there's nothing to do
//   4. drainDirty(db, narrate, opts) — narrates the dirty backlog grain-by-grain

import type { Database } from "bun:sqlite";
import { closeReadyWindows } from "./state-machine";
import { drainDirty, type NarrateFn, type DrainOptions, type DrainResult } from "./drain";
import { countDirty } from "./lego";
import { getUserIdentity, loadUserMarkdown } from "../identity";

export interface OrchestrateOptions extends Omit<DrainOptions, "identity" | "userContext"> {
  /** Override identity hydration (tests pass stubs). */
  identityOverride?: unknown;
  /** Override userContext hydration (tests pass stubs). */
  userContextOverride?: string;
}

export async function orchestrate(
  db: Database,
  narrate: NarrateFn,
  asOf: number,
  opts: OrchestrateOptions = {},
): Promise<DrainResult> {
  const log = opts.log ?? (() => {});

  // 1. Close windows that are ready (pending → dirty)
  const newlyClosed = closeReadyWindows(db, asOf);
  if (newlyClosed.length > 0) {
    log(`[orchestrate] closed ${newlyClosed.length} ready windows`);
  }

  // 2. Early exit if nothing to do — skips identity hydration entirely
  if (newlyClosed.length === 0 && countDirty(db) === 0) {
    return {
      narrated: { atom: 0, session: 0, day: 0, week: 0 },
      failed: [],
      abandoned: [],
      remaining: 0,
      passes: 0,
      durationMs: 0,
    };
  }

  // 3. Hydrate identity + context (lazily — only when there's work to do)
  const identity = opts.identityOverride ?? getUserIdentity(db);
  const userContext = opts.userContextOverride ?? loadUserMarkdown(db) ?? "";

  // 4. Drain
  return drainDirty(db, narrate, {
    ...opts,
    identity,
    userContext,
  });
}

// Re-export the core types so callers can import from one place.
export type { NarrateFn, NarrateRequest, NarrateResponse, DrainResult } from "./drain";
export type { Grain } from "./coord";
