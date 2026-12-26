// Prior-sibling context for the ATOM grain (Phase 3, 2026-06-02).
//
// WHY: a continuation atom is born vague — "set up tasks for the fix", "ok do
// it", "fix them" — because, read in isolation, its back-references ("the fix",
// "it", "them") point at nothing. Feeding the model the PREVIOUS moment's
// one-line headline lets it resolve those references. Validated 2026-06-02:
// with the prior headline as CONTEXT, "setting up tasks for the fix" resolved
// to the concrete fix it continued. The BASE prompt's CONTEXT guardrail
// constrains the model to use it ONLY to resolve references — never to narrate
// the prior as if it happened here.
//
// SCOPE — ATOMS ONLY. Clusters and days are self-contained aggregators; feeding
// them prior context bleeds the previous arc into the current one (proven: a
// cluster opened with its predecessor's arc + fabricated an aggregate count).
// So this is wired only into the atom narrator; container narrators pass "".
//
// "Previous" is keyed on source + scope_key — i.e. the previous moment in the
// SAME conversation/session (a Claude session UUID, a Gmail thread id, …),
// NOT merely the previous atom in wall-clock time. This is tighter than the
// read-harness's per-cluster scope and avoids cross-thread bleed (a Gmail
// atom never inherits a Claude atom's headline).
//
// RECENCY BOUND — a whole day's Claude work is ONE scope_key, and it can contain
// multi-hour idle gaps (observed: a 10h morning→afternoon gap inside one
// session). A prior moment 10h ago is not "what just happened right before
// this", and labelling it so misleads the model. So the prior is used only when
// the idle gap (this.start_ts − prior.end_ts) is within PRIOR_CONTEXT_MAX_GAP_SEC.
// 6h is generous enough to never cut a real intra-session continuation (the
// largest real gap observed mid-session was ~1h47m) while cleanly resetting at
// a genuine session break.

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
