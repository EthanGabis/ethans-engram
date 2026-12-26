// Drainer — the orchestrator's narration loop.
//
// Iterates dirty legos in strict grain order (atom → session → day →
// week) within one pass. Multiple passes run until backlog is empty, all
// budgets exhausted, or no progress is made.
//
// CRITICAL: serial within each grain. The for-of-await pattern below is
// load-bearing — do NOT use Promise.all here. The empty-days bug's structural
// fix depends on each lego's narration completing before the next starts, so
// propagateUpward sees consistent state. Optimizing for parallel narration
// breaks this invariant and re-introduces the bug class.

import type { Database } from "bun:sqlite";
import type { Grain } from "./coord";
import type { LegoRow } from "./lego";
import {
  getDirtyLegos,
  getDirtyDayWindows,
  getWeekForDayStart,
  weekDaysAllTerminal,
  persistNarration,
  markFailed,
  incrementRetryCount,
  countDirty,
  getLegoByCoord,
  deleteLego,
} from "./lego";
import { propagateUpward } from "./state-machine";
import type { GrainEvent } from "./narrator-wrapper";

// ---------------------------------------------------------------------------
// Narrate contract — the callback the drainer invokes per lego.
// ---------------------------------------------------------------------------

export interface NarrateRequest {
  lego: LegoRow;
  db: Database;
  /** Hydrated once at orchestrate() entry; passed through. */
  identity?: unknown;
  userContext?: string;
}

export interface NarrateResponse {
  ok: boolean;
  content: string;
  summary: string;
  /** Optional rendered timeline to persist alongside content. */
  timeline?: string;
  /** Optional union-of-children-subjects JSON to persist. */
  subjects?: string;
  /** Optional stats JSON delta to persist. */
  stats?: string;
  /** Raw LLM output for debugging on failures. */
  raw?: string;
  /** Wall-clock time of the narrate call (ms). */
  elapsedMs: number;
  /** Permanent failure — caller should mark state='failed' immediately
   *  without counting against retry budget. Use for data conditions that
   *  can never succeed: oversize payload that exceeds context window,
   *  zero events on an atom, malformed JSON in source events, etc.
   *  Without this, the drainer retries 10 times on a hopeless case. */
  permanent?: boolean;
  /** No-empty-legos signal — caller determined the lego has no content
   *  worth narrating (e.g. empty timeline at non-atom grains because all
   *  children are still dirty/empty). Drainer DELETES the lego instead
   *  of marking it done-with-empty-content. Empty done legos propagate
   *  the same problem upward; deletion makes the absence honest.
   *
   *  Distinct from `permanent` (failure): an abandoned lego is not a
   *  failed narration, it's a structural "nothing to narrate" decision.
   *  Use abandoned for: non-atom grain with sub-MIN_TIMELINE_CHARS
   *  timeline. Use permanent for: real narrator errors that retries
   *  cannot fix (oversize payload, missing events). */
  abandoned?: boolean;
}

export type NarrateFn = (req: NarrateRequest) => Promise<NarrateResponse>;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface GrainBudgets {
  atom: number;
  session: number;
  day: number;
  week: number;
}

export const DEFAULT_BUDGETS: GrainBudgets = {
  atom: 10_000,
  session: 1_000,
  day: 500,
  week: 100,
};

/** Max retries before transitioning dirty → failed. Spec default = 10. */
export const MAX_RETRIES = 10;

/** Max drain-loop iterations before bailing. Spec default = 25. */
export const MAX_DRAIN_PASSES = 25;

// Sessions are NOT drainer-managed — the day-grain handler narrates them
// recursively in one pass (see narrator-wrapper.ts::walkCluster). Cluster
// legos are direct-written as state='done' inside the day handler, bypassing
// the drainer. Dropping 'session' from GRAIN_ORDER prevents the multi-pass
// convergence dance where the day narrates first with sparse input, sessions
// narrate next, then the day re-narrates. Single-pass: cleaner, faster, no
// orphans. Tick was removed entirely in Phase 9 of the V7 migration.
// DrainableGrain narrows Grain to the subset the drainer actually iterates.
// Sessions are direct-written by the day handler (state='done' from the
// outset, bypassing drain). Tick remains in coord.ts:Grain until Phase 13.
type DrainableGrain = "atom" | "day" | "week";
const GRAIN_ORDER: DrainableGrain[] = ["atom", "day", "week"];

export interface DrainOptions {
  budgets?: Partial<GrainBudgets>;
  log?: (msg: string) => void;
  identity?: unknown;
  userContext?: string;
  /** Catchup day-by-day (2026-06-03). When true, the drain loop runs the
   *  chronological per-day branch: getDirtyDayWindows ASC → narrateOne(day)
   *  (whose day handler narrates that day's atoms cluster-by-cluster) → weeks
   *  last. Default false → the original grain-batched loop (LIVE — atoms drain
   *  promptly for prompt latency). Catchup sets true; live omits it. */
  dayPartitioned?: boolean;
  /** Optional progress sink — receives day_start/day_done from this loop and,
   *  threaded into the narrator wrapper, item_done/cluster_done from the day
   *  walk. Undefined → silent. */
  onProgress?: (ev: GrainEvent) => void;
}

export interface DrainResult {
  narrated: { atom: number; session: number; day: number; week: number };
  failed: Array<{ coord: string; grain: Grain; reason: string }>;
  /** Legos deleted by the no-empty-legos rule because their timeline was
   *  empty (all children were still dirty/empty). Distinct from `failed`:
   *  these are not narration errors — they're "nothing to narrate" decisions.
   *  The lego row is deleted, so it won't show up in future `countDirty`. */
  abandoned: Array<{ coord: string; grain: Grain; reason: string }>;
  remaining: number;
  passes: number;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// drainDirty — main loop. Returns when:
//   - dirty backlog reaches 0, OR
//   - all budgets exhausted across a pass, OR
//   - MAX_DRAIN_PASSES reached, OR
//   - no progress made in a pass (all dirty legos stuck — likely retry-loops)
// ---------------------------------------------------------------------------

export async function drainDirty(
  db: Database,
  narrate: NarrateFn,
  opts: DrainOptions = {},
): Promise<DrainResult> {
  const t0 = Date.now();
  const budgets: GrainBudgets = { ...DEFAULT_BUDGETS, ...(opts.budgets ?? {}) };
  const log = opts.log ?? (() => {});

  const result: DrainResult = {
    narrated: { atom: 0, session: 0, day: 0, week: 0 },
    failed: [],
    abandoned: [],
    remaining: 0,
    passes: 0,
    durationMs: 0,
  };

  for (let pass = 1; pass <= MAX_DRAIN_PASSES; pass++) {
    result.passes = pass;
    if (countDirty(db) === 0) break;

    log(`[drain] pass ${pass} — ${countDirty(db)} dirty legos`);

    if (opts.dayPartitioned) {
      // ---- CATCHUP: chronological, one day at a time, cluster-by-cluster ----
      // getDirtyDayWindows is ORDER BY start_ts ASC (HARD contract). One
      // narrateOne(day) call runs narrateDayRecursive, which narrates that
      // day's not-yet-done atoms cluster-by-cluster, then the clusters, then
      // the day. No atom-grain phase exists here — an in-window atom is
      // narrated in exactly one place (the day walk).
      const dayWindows = getDirtyDayWindows(db);
      // Visible plain-log marker (R4, 2026-06-03) so the day-partitioned path
      // is observable WITHOUT ENGRAM_PROGRESS_NDJSON. Distinguishes catchup's
      // chronological drain from the grain-batched `[drain]   <grain>:` lines.
      log(`[drain] day-partitioned: ${dayWindows.length} days`);
      for (const dw of dayWindows) {
        const dayLego = getLegoByCoord(db, dw.coord);
        if (dayLego && dayLego.state === "dirty") {
          opts.onProgress?.({ kind: "day_start", coord: dw.coord, start_ts: dw.start_ts, end_ts: dw.end_ts });
          const outcome = await narrateOne(db, narrate, dayLego, opts);   // SERIAL
          applyOutcome(db, result, dayLego, "day", outcome, opts);        // emits day_done on success

          // Narrate this day's WEEK the moment ALL its days are terminal, so a
          // long catchup lands week-by-week instead of all weeks at the very
          // end. The gate is weekDaysAllTerminal (no day in the week's span is
          // still pending/dirty) — NOT the week's 'dirty' flag: propagateUpward
          // → markContainerDirty flips even a still-OPEN week to 'dirty', so
          // 'dirty' alone is not "ready". Hence a fully-closed backlog week
          // fires right after its last day narrates, while the current open week
          // (today's day still pending) correctly waits until the week closes. A
          // day still retrying keeps the week un-ready, so the outer multi-pass
          // loop revisits it once the day resolves → the week narrates exactly
          // once, after its genuinely-last day (retries included). The DAY stays
          // the loop spine: a week-keyed loop would skip a still-open week's days
          // (its week isn't dirty at pass start) and stall a mid-week catchup.
          const wk = getWeekForDayStart(db, dw.start_ts);
          if (wk && wk.state === "dirty" && weekDaysAllTerminal(db, wk.start_ts, wk.end_ts)) {
            const wkOutcome = await narrateOne(db, narrate, wk, opts);
            applyOutcome(db, result, wk, "week", wkOutcome, opts);
          }
        }
      }
      // Backstop: a dirty week whose days are ALL terminal but that got no
      // inline check this pass (e.g. its window closed only now, its days long
      // done). Readiness-gated — never narrates a week while any day is unfinished.
      for (const wk of getDirtyLegos(db, "week", budgets.week)) {
        if (weekDaysAllTerminal(db, wk.start_ts, wk.end_ts)) {
          const outcome = await narrateOne(db, narrate, wk, opts);
          applyOutcome(db, result, wk, "week", outcome, opts);
        }
      }
    } else {
      // ---- LIVE: original grain-batched loop — atoms drain promptly. UNCHANGED. ----
      // STRICT SERIAL ORDER per grain. DO NOT parallelize — this is the
      // structural fix for the empty-days bug. See drain.ts header comment.
      for (const grain of GRAIN_ORDER) {
        const budget = budgets[grain];
        const dirtyLegos = getDirtyLegos(db, grain, budget);
        if (dirtyLegos.length === 0) continue;

        log(`[drain]   ${grain}: ${dirtyLegos.length} dirty`);

        for (const lego of dirtyLegos) {
          const outcome = await narrateOne(db, narrate, lego, opts);      // SERIAL — NO Promise.all
          applyOutcome(db, result, lego, grain, outcome, opts);
        }
      }
    }
  }
  // Note: no "no-progress" early-exit. A lego stuck in retries leaves dirty
  // count unchanged each pass, but is making progress (retry_count++). Trust
  // MAX_DRAIN_PASSES as the bound — combined with MAX_RETRIES, the worst
  // case is one stuck lego across MAX_RETRIES passes before it goes 'failed'.

  result.remaining = countDirty(db);
  result.durationMs = Date.now() - t0;
  log(`[drain] done passes=${result.passes} narrated=${JSON.stringify(result.narrated)} failed=${result.failed.length} abandoned=${result.abandoned.length} remaining=${result.remaining} duration=${result.durationMs}ms`);
  return result;
}

// ---------------------------------------------------------------------------
// applyOutcome — shared success/retry/failed/abandoned handling for one lego.
//
// Extracted (2026-06-03) from the inline drain block so the live grain-batched
// branch and the catchup day-partitioned branch handle outcomes identically.
// Mutates `result`, runs propagateUpward on success (on the lego as passed —
// for a day it dirties the week, for an atom in the live branch it dirties the
// day), and emits a day_done progress event on a day-grain success.
// ---------------------------------------------------------------------------

function applyOutcome(
  db: Database,
  result: DrainResult,
  lego: LegoRow,
  grain: DrainableGrain,
  outcome: NarrateOutcome,
  opts: DrainOptions,
): void {
  const log = opts.log ?? (() => {});
  if (outcome.kind === "success") {
    result.narrated[grain]++;
    // propagateUpward only on success — failed legos don't dirty parents.
    propagateUpward(db, lego);
    if (grain === "day") {
      const fresh = getLegoByCoord(db, lego.coord);
      opts.onProgress?.({
        kind: "day_done", coord: lego.coord,
        summary: fresh?.summary ?? "", start_ts: lego.start_ts, end_ts: lego.end_ts,
      });
    }
  } else if (outcome.kind === "failed") {
    result.failed.push({ coord: lego.coord, grain, reason: outcome.reason });
  } else if (outcome.kind === "abandoned") {
    // Lego was deleted (no content worth narrating). Do NOT propagate — the
    // parent's child-fetch SQL will simply not see this row. Track the
    // deletion for observability + the prod sanity check.
    result.abandoned.push({ coord: lego.coord, grain, reason: outcome.reason });
    log(`[drain]     abandoned ${lego.coord} (${outcome.reason})`);
  } else if (outcome.kind === "skip") {
    // Re-fetch found a non-dirty state (deleted, or already done/failed by
    // another path). No-op: not a narration, not a retry, not a failure.
  }
  // outcome.kind === "retry": stays dirty, retry_count incremented; next pass
  // picks it up. After MAX_RETRIES the next pass marks it 'failed' and removes
  // it from the dirty set naturally.
}

// ---------------------------------------------------------------------------
// narrateOne — single-lego narration + persist + retry/fail handling.
//
// Returns a discriminated outcome:
//   - "success": narrated and persisted (state='done')
//   - "retry":   narrator returned ok=false, still under budget; stays dirty
//   - "failed":  narrator returned ok=false, MAX_RETRIES exhausted; state='failed'
// ---------------------------------------------------------------------------

type NarrateOutcome =
  | { kind: "success" }
  | { kind: "retry"; reason: string }
  | { kind: "failed"; reason: string }
  | { kind: "abandoned"; reason: string }  // lego deleted: nothing worth narrating
  | { kind: "skip"; reason: string };  // re-fetch found non-dirty state — not a retry

async function narrateOne(
  db: Database,
  narrate: NarrateFn,
  lego: LegoRow,
  opts: DrainOptions,
): Promise<NarrateOutcome> {
  // Re-fetch the lego in case state changed since we queued it (e.g., another
  // ingest path marked it failed or done). Skip rather than retry — no point
  // re-narrating a done lego or counting the deletion against retry budget.
  const fresh = getLegoByCoord(db, lego.coord);
  if (!fresh) return { kind: "skip", reason: "lego deleted before narration" };
  if (fresh.state !== "dirty") return { kind: "skip", reason: `state=${fresh.state}` };

  let response: NarrateResponse;
  try {
    response = await narrate({
      lego: fresh,
      db,
      identity: opts.identity,
      userContext: opts.userContext,
    });
  } catch (err) {
    // Treat thrown errors as failed narration attempts.
    const reason = err instanceof Error ? err.message : String(err);
    return handleFailure(db, fresh, reason);
  }

  if (response.ok) {
    persistNarration(db, {
      coord: fresh.coord,
      content: response.content,
      summary: response.summary,
      timeline: response.timeline,
      subjects: response.subjects,
      stats: response.stats,
    });
    return { kind: "success" };
  }

  // No-empty-legos: narrator signaled this lego has nothing worth narrating
  // (e.g. empty timeline at non-atom grain). Delete the lego row outright
  // rather than mark it done-with-empty-content. An empty done lego
  // propagates the same problem upward — the parent sees an empty stub.
  // Hard deletion makes the absence honest: the parent's child-fetch SQL
  // simply won't return a row for this window. FK cascade clears any
  // lego_subjects entries. Atom grain MUST NOT trigger this (atom failure
  // modes are real errors that go through `permanent`); the wrapper only
  // sets `abandoned` for non-atom grains.
  if (response.abandoned === true) {
    deleteLego(db, fresh.coord);
    return { kind: "abandoned", reason: response.raw ?? "empty-timeline" };
  }

  // ok=false path. `permanent` short-circuits the retry budget — used when
  // the narrator detects a data condition that can never succeed (e.g.,
  // single event with 138K chars exceeding the 32K context window).
  return handleFailure(db, fresh, response.raw ?? "narration returned ok=false", response.permanent === true);
}

function handleFailure(db: Database, lego: LegoRow, reason: string, permanent: boolean = false): NarrateOutcome {
  if (permanent || lego.retry_count + 1 >= MAX_RETRIES) {
    markFailed(db, lego.coord);
    return { kind: "failed", reason };
  }
  incrementRetryCount(db, lego.coord);
  return { kind: "retry", reason };
}

// ---------------------------------------------------------------------------
// Helpers for narrator-callback implementations.
// ---------------------------------------------------------------------------

/** Get children of a parent lego whose state is 'done' or 'failed' —
 *  the rollup filter that prevents `(unnarrated · ...)` placeholders from
 *  reaching the parent narrator. */
export function getCompletedChildren(db: Database, parent: LegoRow): LegoRow[] {
  const childGrain = childGrainOf(parent.grain);
  if (!childGrain) return [];
  return db.prepare(`
    SELECT * FROM legos
    WHERE grain = ?
      AND state IN ('done', 'failed')
      AND start_ts >= ? AND start_ts < ?
    ORDER BY start_ts ASC, coord ASC
  `).all(childGrain, parent.start_ts, parent.end_ts) as LegoRow[];
}

function childGrainOf(grain: Grain): Grain | null {
  switch (grain) {
    case "atom":    return null;     // atoms have no children
    case "session": return "atom";   // cluster legos roll up atom children directly
    case "day":     return "session";
    case "week":    return "day";
    // "tick" remains in the Grain union until Phase 13 narrows it. The
    // drainer never sees tick legos under V7 (closeReadyWindows no longer
    // creates them and isSingletonTick is gone), so this branch is dead
    // code; return null defensively to satisfy exhaustiveness without
    // claiming a parent relationship.
    default:        return null;
  }
}
