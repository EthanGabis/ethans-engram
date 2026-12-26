// engram filter-decide <source> <key> <yes|no>
// engram filter-decide --all <yes|no>
//
// User-facing resolution for PENDING REVIEW candidates. `yes` writes the
// associated filter rule to config (the sender / chat is silently filtered
// from now on), retroactively marks affected days dirty, and (by default)
// runs the cascade inline so the user sees re-narrated legos before the
// command returns. `no` writes a dismissal entry so the conversation never
// re-surfaces in PENDING REVIEW again.
//
// Single-target shape: re-runs drift for the named source, finds the
// matching candidate, and applies the decision to it.
// --all shape: pulls every current candidate across both sources and applies
// the same decision in bulk.
//
// Cascade inline by default (Fix 2 in plan):
//   When the user hides one sender they expect engram to fix the affected
//   memory immediately, not queue silent work for a future cron. For a
//   typical 1-50 days, this is 1-15 minutes — tolerable. Pass `cascade:
//   false` (CLI `--no-cascade`) to revert to the old "queue dirty and exit"
//   behavior.

import {
  addFilterRules,
  addFilterDismissed,
  type FilterRule,
} from "../../config";
import type { Database } from "bun:sqlite";
import { openDb, markLegoDirty } from "../../db";
import { dateStrOf, tsAtLocalMidnight } from "../../clock";
import { serializeCoord } from "../../orchestrator/coord";
import { compileRulesToSqlPredicate } from "../../events/filter-rules";
import { invalidateFilterRuleCache } from "../../events/predicates";
import {
  listPendingCandidates,
  findCandidate,
  type NamedCandidate,
} from "./pending-review";
import {
  runCascade,
  type NarrateFn,
  type NarrateRequest,
  type NarrateResponse,
} from "../../replay/service";
import {
  buildNarrateSystemPrompt,
  buildNarrateUserPrompt,
} from "../../narrate/prompt";
import { callOllama } from "../../narrate/ollama";

export interface FilterDecideOpts {
  source?: string;
  key?: string;
  decision: "yes" | "no";
  all?: boolean;
  /**
   * Run the dirty-cascade inline after marking ticks dirty (default true).
   * Set to false for `--no-cascade` (fast exit; user reruns cascade-dirty.ts
   * manually).
   */
  cascade?: boolean;
  /** Test seam: override the DB handle so tests can pass `:memory:`. */
  _db?: Database;
  /**
   * Test seam: deterministic narrator. Production omits this and gets the
   * default ollama narrator (model from ENGRAM_MODEL or QWEN_LOCKED =
   * the default in src/narrate/default-model.ts).
   */
  _narrate?: NarrateFn;
}

export interface FilterDecideResult {
  decision: "yes" | "no";
  /** Human-readable names of the chats acted on — what the agent relays to
   *  the user. */
  names?: string[];
  rulesAdded: number;
  dismissalsAdded: number;
  daysDirtied: number;
  eventsMatched: number;
  capped: boolean;
  /** Populated when cascade ran inline; undefined otherwise. */
  cascade?: {
    sessions_narrated: number;
    days_narrated: number;
    weeks_narrated: number;
    duration_seconds: number;
    dirty_backlog_remaining: number;
  };
}

// Default narrator: calls ollama with the same prompt buildup as cascade-dirty.ts.
// ENGRAM_MODEL is read inside callOllama so the model override propagates without
// extra plumbing.
function defaultNarrate(): NarrateFn {
  return async (req: NarrateRequest): Promise<NarrateResponse> => {
    const system = buildNarrateSystemPrompt();
    const user = buildNarrateUserPrompt({
      grain: req.grain,
      coord: req.coord,
      timeline: req.timeline,
      priorContext: req.priorText || undefined,
      userContext: req.userContext,
    });
    const t0 = Date.now();
    const r = await callOllama(system, user);
    return { ...r, elapsedMs: Date.now() - t0 };
  };
}

export async function runFilterDecide(opts: FilterDecideOpts): Promise<FilterDecideResult> {
  const db: Database = opts._db ?? openDb();
  const now = Math.floor(Date.now() / 1000);

  // One shared, name-resolved candidate list — the same list the briefing
  // showed the user, so a name here is exactly what the briefing displayed.
  // excludeResolved:false so an already-filtered/dismissed chat still resolves
  // (keeps `yes`/`no` idempotent — re-deciding dedupes rather than erroring).
  const allCandidates = listPendingCandidates(db, now, { excludeResolved: false });
  let targets: NamedCandidate[];
  if (opts.all) {
    targets = allCandidates;
  } else {
    if (!opts.source || !opts.key) {
      process.stderr.write(
        "Usage: engram filter-decide gmail <name-or-key> <yes|no>\n",
      );
      process.exit(1);
    }
    // Resolve by display NAME (what the agent showed the user) or raw key
    // (back-compat for scripts). Scoped to the named source so a name can't
    // collide across sources.
    const found = findCandidate(
      allCandidates.filter((c) => c.source === opts.source),
      opts.key,
    );
    if (!found) {
      process.stderr.write(
        `No flagged conversation matches "${opts.key}" for ${opts.source}.\n`,
      );
      process.exit(1);
    }
    targets = [found];
  }

  // The human-readable names — what the agent relays to the user.
  const names = targets.map((t) => t.display);
  const namesList = names.map((n) => `"${n}"`).join(", ");

  if (opts.decision === "yes") {
    const rules: FilterRule[] = targets.map((t) => ({
      source: t.source as "gmail",
      match: t.match,
      added_ts: now,
      reason: "drift-surfaced",
    }));
    await addFilterRules(rules);
    // Drop the affectsNarration filter-rules cache so the next inserted
    // event sees the new hide rule immediately (prevents creating new lego
    // placeholders for the just-filtered chat).
    invalidateFilterRuleCache();
    const stats = retroactivelyDirtyForFilterRules(db, rules);

    // Cascade is on by default — `engram filter-decide` is the moment the
    // user expects their hide to actually take effect, not a queue-and-pray
    // operation. Tests opt out via `cascade: false` so they don't try to
    // talk to ollama. CLI users opt out via `--no-cascade` (see src/cli/index.ts).
    const shouldCascade = opts.cascade !== false && stats.daysDirtied > 0;
    if (!shouldCascade) {
      process.stdout.write(
        `Hidden ${namesList}. Re-narration queued (${stats.daysDirtied} days).\n`,
      );
      return {
        decision: "yes",
        names,
        rulesAdded: rules.length,
        dismissalsAdded: 0,
        daysDirtied: stats.daysDirtied,
        eventsMatched: stats.eventsMatched,
        capped: stats.capped,
      };
    }

    process.stdout.write(
      `Hidden ${namesList}. Marked ${stats.daysDirtied} days dirty.\n` +
        `Re-narrating inline (use --no-cascade to skip and run scripts/cascade-dirty.ts manually)...\n`,
    );
    const narrate = opts._narrate ?? defaultNarrate();
    const cascade = await runCascade(db, narrate, {
      log: (s) => process.stdout.write(`${s}\n`),
      onLegoProgress: (info) => {
        const secs = (info.elapsedMs / 1000).toFixed(1);
        process.stdout.write(
          `  [${info.grain} ${info.index}/${info.total}] ${info.coord} (${secs}s)\n`,
        );
      },
      // SCOPED cascade: only re-narrate the chain rooted at the days WE
      // just marked dirty. Pre-existing dirty legos (daemon backlog, manual
      // edits) stay dirty for those processes to handle — hiding a sender
      // is a surgical re-narration, not a global cleanup. See plan Fix 2.
      scope: { initialDayCoords: stats.dayCoords },
    });
    const mins = Math.floor(cascade.duration_seconds / 60);
    const rem = cascade.duration_seconds % 60;
    const totalTime = mins > 0 ? `${mins}m${rem.toString().padStart(2, "0")}s` : `${rem}s`;
    process.stdout.write(
      `Done. ${cascade.sessions_narrated} sessions + ${cascade.days_narrated} days + ${cascade.weeks_narrated} weeks re-narrated. Total: ${totalTime}.\n`,
    );
    if (cascade.dirty_backlog_remaining > 0) {
      process.stdout.write(
        `(${cascade.dirty_backlog_remaining} dirty legos still remaining — rerun scripts/cascade-dirty.ts to clear.)\n`,
      );
    }
    return {
      decision: "yes",
      names,
      rulesAdded: rules.length,
      dismissalsAdded: 0,
      daysDirtied: stats.daysDirtied,
      eventsMatched: stats.eventsMatched,
      capped: stats.capped,
      cascade: {
        sessions_narrated: cascade.sessions_narrated,
        days_narrated: cascade.days_narrated,
        weeks_narrated: cascade.weeks_narrated,
        duration_seconds: cascade.duration_seconds,
        dirty_backlog_remaining: cascade.dirty_backlog_remaining,
      },
    };
  }

  // decision === "no" — dismissal
  const dismissals = targets.map((t) => ({
    source: t.source,
    conversation_key: t.conversation_key,
    dismissed_ts: now,
  }));
  await addFilterDismissed(dismissals);
  process.stdout.write(
    `Keeping ${namesList} visible — won't ask again.\n`,
  );
  return {
    decision: "no",
    names,
    rulesAdded: 0,
    dismissalsAdded: dismissals.length,
    daysDirtied: 0,
    eventsMatched: 0,
    capped: false,
  };
}

/**
 * Mark every DAY lego covering an event that matches one of `rules` as dirty.
 * Under V7, days are the canonical re-clustering boundary: the day handler
 * re-clusters atoms (with filtered events now excluded) and re-narrates the
 * day, then propagateDirty bubbles up to week.
 *
 * We don't dirty session/week directly: trusting the cascade keeps the
 * dirty-set minimal and idempotent. `markLegoDirty` is a no-op on legos that
 * aren't currently `done`, so a missing day row simply doesn't tick its
 * counter — no harm, no spurious dirty.
 *
 * Bounded by `maxAffected` (default 500) so a rule that retroactively matches
 * many years of history doesn't OOM the dirty queue. Returns `capped=true`
 * when the cap was hit; callers can rerun until cleared.
 */
export function retroactivelyDirtyForFilterRules(
  db: Database,
  rules: FilterRule[],
  lookbackDays: number = 30,
  maxAffected: number = 500,
): {
  daysDirtied: number;
  eventsMatched: number;
  capped: boolean;
  /**
   * Coords of the days that were actually transitioned to dirty by THIS
   * call. The caller (filter-decide) passes these into runCascade as the
   * scope set so the cascade only re-narrates the affected chain. We omit
   * days that were already dirty (markLegoDirty returns false) — they're
   * unrelated work in progress and the caller has no business sweeping
   * them as part of this filter decision.
   */
  dayCoords: string[];
} {
  if (rules.length === 0) {
    return { daysDirtied: 0, eventsMatched: 0, capped: false, dayCoords: [] };
  }
  const predicate = compileRulesToSqlPredicate(rules);
  if (predicate === "1=1") {
    return { daysDirtied: 0, eventsMatched: 0, capped: false, dayCoords: [] };
  }
  const lookbackTs = Math.floor(Date.now() / 1000) - lookbackDays * 86400;
  // compileRulesToSqlPredicate returns "NOT (matches)" — flip it back so we
  // select events that DO match. The compiled fragment already references
  // `e.payload` / `e.source`, so keep the alias.
  const affected = db
    .query<{ ts: number }, [number, number]>(
      `SELECT e.ts FROM raw_events e
        WHERE NOT (${predicate})
          AND e.ts >= ?
        ORDER BY e.ts DESC
        LIMIT ?`,
    )
    .all(lookbackTs, maxAffected);
  const days = new Set<string>();
  for (const r of affected) {
    days.add(serializeCoord("day", tsAtLocalMidnight(dateStrOf(r.ts))));
  }
  let daysDirtied = 0;
  const dayCoords: string[] = [];
  for (const coord of days) {
    if (markLegoDirty(db, coord)) {
      daysDirtied += 1;
      dayCoords.push(coord);
    }
  }
  return {
    daysDirtied,
    eventsMatched: affected.length,
    capped: affected.length === maxAffected,
    dayCoords,
  };
}
