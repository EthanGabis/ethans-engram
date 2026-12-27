// The previous moment as context for an atom.
//
// Read alone, a continuation is vague: "ok do it", "fix them". The headline of the previous moment
// tells the model what "it" is. The base prompt allows the context only for that, not as an event to
// narrate.
//
// Only for atoms. A cluster or a day that sees earlier events writes them into its own summary, so the
// other narrators pass "".
//
// "Previous" means the previous moment with the same source and scope_key (one Claude session, one
// Gmail thread), not the previous one on the clock. An email never gets a headline from a coding session.
//
// One session can have a gap of many hours, and what happened ten hours ago does not explain "it". The
// prior is used only when the gap (this.start_ts − prior.end_ts) is within PRIOR_CONTEXT_MAX_GAP_SEC.

import type { Database } from "bun:sqlite";

/** Max idle gap (seconds) between the prior atom's end and this atom's start
 *  for the prior to still count as "immediately preceding". Tunable; 6h chosen
 *  to span a workday's sub-sessions without bridging a real break. */
export const PRIOR_CONTEXT_MAX_GAP_SEC = 6 * 60 * 60;

export interface PriorSiblingOpts {
  /** This atom's source (gmail | claude | git | …). */
  source: string;
  /** This atom's scope_key (conversation/session id). null/"" → atomic source
   *  with no continuation → no prior context. */
  scopeKey: string | null;
  /** This atom's start_ts (unix seconds). Only strictly-earlier atoms qualify. */
  beforeTs: number;
  /** Override the recency bound (seconds). Defaults to PRIOR_CONTEXT_MAX_GAP_SEC. */
  maxGapSec?: number;
}

/**
 * The headline (summary) of the previous DONE atom in the same source + scope,
 * if it is recent enough to be a genuine continuation; otherwise "".
 *
 * Matches on json_extract(stats,…) because scope_key + source live in the lego
 * `stats` JSON in EVERY creation path (orchestrator createPending, forward-walk
 * upsertLego, dirty-only) — the top-level scope_key column is only populated by
 * the orchestrator path, so stats is the reliable key.
 *
 * Empty-summary priors are skipped (we want the most recent atom that actually
 * carries content); self is excluded by the strict `start_ts < beforeTs`.
 */
export function priorSiblingHeadline(db: Database, opts: PriorSiblingOpts): string {
  const { source, scopeKey, beforeTs } = opts;
  // Atomic sources (calendar, single-email, git commit) have no scope and no
  // continuation — nothing to carry forward.
  if (!scopeKey || scopeKey.length === 0) return "";

  const row = db
    .query(
      `SELECT summary, end_ts FROM legos
        WHERE grain = 'atom'
          AND state = 'done'
          AND json_extract(stats, '$.source')    = ?
          AND json_extract(stats, '$.scope_key') = ?
          AND start_ts < ?
          AND summary IS NOT NULL AND summary != ''
        ORDER BY start_ts DESC
        LIMIT 1`,
    )
    .get(source, scopeKey, beforeTs) as { summary: string; end_ts: number } | null;

  if (!row) return "";

  const maxGap = opts.maxGapSec ?? PRIOR_CONTEXT_MAX_GAP_SEC;
  // Idle gap too large → the prior is a different work session, not the
  // immediately-preceding moment. Do NOT fall back to an even-older atom;
  // older is staler.
  if (beforeTs - row.end_ts > maxGap) return "";

  return row.summary;
}
