// Drainer — the orchestrator's narration loop.
//
// Narrates dirty legos in grain order (atom → day → week). Passes repeat until nothing is dirty
// or MAX_DRAIN_PASSES is reached.
//
// One lego at a time: do not use Promise.all here. A day reads the summaries of its children, and
// propagateUpward marks it dirty when a child is done, so a child must be finished before its
// parent starts. Parallel narration produces empty days.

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

/** Max retries before dirty → failed. */
export const MAX_RETRIES = 10;

/** Max drain-loop passes. */
export const MAX_DRAIN_PASSES = 25;

// The grains that the drain loop narrates. Sessions are missing on purpose: the day handler
// narrates its clusters itself, bottom-up in one pass, and stores them as done
// (narrator-wrapper.ts walkCluster). As a separate grain, the day would be narrated twice: once
// before its sessions and once after.
type DrainableGrain = "atom" | "day" | "week";
const GRAIN_ORDER: DrainableGrain[] = ["atom", "day", "week"];

export interface DrainOptions {
  budgets?: Partial<GrainBudgets>;
  log?: (msg: string) => void;
  identity?: unknown;
  userContext?: string;
  /**
   * Catchup sets this: work through the days in order of time (getDirtyDayWindows), where the day
   * handler also narrates that day's atoms, and narrate the weeks last. The default, for live use,
   * goes grain by grain, so new atoms are narrated soon.
   */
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
      // ---- catchup: one day at a time, in order of time ----
      // getDirtyDayWindows sorts by start_ts ASC, and this loop depends on it. narrateOne(day) runs
      // narrateDayRecursive, which narrates the day's atoms, then its clusters, then the day. There is
      // no separate atom phase, so each atom is narrated in one place only.
      const dayWindows = getDirtyDayWindows(db);
      // Logged so that a plain log also shows which of the two loops runs.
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
      // ---- live: grain by grain ----
      // One at a time, see the header.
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
// applyOutcome — success, retry, failure and abandoned handling, shared by both loops.
// Updates `result`, marks the parent dirty on success, and reports day_done for a day.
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
    // deletion so that the caller can report it.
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
    // "tick" is in the Grain union but no tick lego exists, so there is no child grain to return.
    default:        return null;
  }
}
