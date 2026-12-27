// Drift detection: surface "noisy senders" the user has stopped engaging with.
//
// A conversation surfaces when ALL of:
//   1. received_count >= minReceived (default 3)
//   2. first_seen_ts <= now - minAgeDays * 86400 (default 14d) — old enough that
//      we have a stable signal, not a fresh contact
//   3. No reply by the user in the last noReplyMonths (default 6). Two sources count:
//      - raw_events that match the source's `sentTypeSql`
//      - the `reply_history` table, for replies that are not in raw_events
//
// The adapter holds each key expression twice (`innerKeySql` / `outerKeySql`), because the inner
// query uses `payload` and the outer one uses `e.payload`.

import type { Database } from "bun:sqlite";
import type { FilterRuleMatch } from "../config";

export interface DriftCandidate {
  source: string;
  conversation_key: string;
  match: FilterRuleMatch;
  received_count: number;
  first_seen_ts: number;
  last_seen_ts: number;
  sample_subject: string | null;
}

export interface DriftAdapter {
  source: string;
  /**
   * SQL fragment producing the conversation key in the inner CTE (table is
   * unaliased, so reference `payload` directly).
   * Example: `lower(json_extract(payload, '$.sender'))`
   */
  innerKeySql: string;
  /**
   * SQL fragment producing the conversation key in the outer NOT EXISTS
   * subquery (table aliased as `e`).
   * Example: `lower(json_extract(e.payload, '$.sender'))`
   */
  outerKeySql: string;
  /** SQL fragment producing match-rule JSON for filterRuleFor (inner CTE — uses `payload`) */
  matchRuleSql: string;
  /** SQL WHERE fragment narrowing to received-message events for this source */
  receivedTypeSql: string;
  /** SQL WHERE fragment narrowing to user-sent events for this source */
  sentTypeSql: string;
  /** Optional SQL for a sample-subject column (null OK) — inner CTE, uses `payload`. */
  sampleSubjectSql?: string;
}

export interface DriftOpts {
  /** Compute window: only consider conversations where first_seen_ts <= now - minAgeDays * 86400. Default 14. */
  minAgeDays?: number;
  /** Min received count threshold. Default 3. */
  minReceived?: number;
  /** Reply look-back window (months). User must NOT have replied within this window. Default 6 months. */
  noReplyMonths?: number;
  /** Maximum number of candidates, default 50. The snapshot shows at most 3. */
  limit?: number;
  /** Optional override of "now" for tests. */
  nowTs?: number;
}

export function runDriftDetection(
  db: Database,
  adapter: DriftAdapter,
  opts: DriftOpts = {},
): DriftCandidate[] {
  const now = opts.nowTs ?? Math.floor(Date.now() / 1000);
  const minAgeDays = opts.minAgeDays ?? 14;
  const minReceived = opts.minReceived ?? 3;
  const noReplyMonths = opts.noReplyMonths ?? 6;
  const limit = opts.limit ?? 50;

  // Compute historyDepth: oldest raw_event ts for this source.
  const depthRow = db
    .query<{ oldest_ts: number | null }, [string]>(
      `SELECT MIN(ts) AS oldest_ts FROM raw_events WHERE source = ?`,
    )
    .get(adapter.source);
  const oldestTs = depthRow?.oldest_ts ?? now;
  const historyDepthDays = Math.floor((now - oldestTs) / 86400);

  const ageCutoffTs = now - minAgeDays * 86400;
  const replyCutoffTs = now - noReplyMonths * 30 * 86400;

  // A global check only. The check per conversation is in the HAVING clause below: enough messages
  // (received_count >= minReceived) and an old enough first message (first_seen_ts <= ageCutoffTs).
  // A conversation with an incomplete history fails one of the two and is not reported.
  if (historyDepthDays < minAgeDays) return [];

  // Query: aggregate received events by conversation_key, apply gates.
  //   1. Count of received events >= minReceived
  //   2. MIN(ts) <= ageCutoffTs (first message is old enough)
  //   3. NOT EXISTS recent reply via raw_events sent type
  //   4. NOT EXISTS recent reply via reply_history (covers historical reply
  //      records that may have been pruned from raw_events)
  //   5. filter_rules / filter_dismissed live in config not DB → filtered by
  //      caller post-query.
  const sampleSubjectExpr = adapter.sampleSubjectSql ?? "NULL";

  // NOTE: we inline `adapter.source` as a constant literal column in the CTE
  // ('${sourceLiteral}' AS source). This (a) lets the outer query reference
  // r.source without an extra bind and (b) makes the reply-history correlated
  // subquery self-contained. Adapter SQL is trusted (repo constants), but the
  // source value itself is also a known enum-like string — we escape it
  // defensively just in case.
  const sourceLiteral = adapter.source.replace(/'/g, "''");

  const rows = db
    .query<
      {
        conversation_key: string;
        source: string;
        received_count: number;
        first_seen_ts: number;
        last_seen_ts: number;
        sample_subject: string | null;
        match_json: string;
      },
      [number, number, number, number, number]
    >(
      `WITH received AS (
         SELECT
           ${adapter.innerKeySql} AS conversation_key,
           '${sourceLiteral}'    AS source,
           COUNT(*)              AS received_count,
           MIN(ts)               AS first_seen_ts,
           MAX(ts)               AS last_seen_ts,
           ${sampleSubjectExpr}  AS sample_subject,
           ${adapter.matchRuleSql} AS match_json
         FROM raw_events
         WHERE source = '${sourceLiteral}'
           AND ${adapter.receivedTypeSql}
         GROUP BY conversation_key
         HAVING received_count >= ? AND first_seen_ts <= ?
       )
       SELECT r.* FROM received r
       WHERE NOT EXISTS (
         SELECT 1 FROM raw_events e
         WHERE e.source = '${sourceLiteral}'
           AND ${adapter.sentTypeSql}
           AND e.ts >= ?
           AND ${adapter.outerKeySql} = r.conversation_key
       )
       -- Single-source-of-truth reply-history check (mirrors hasRepliedSince
       -- at src/db/reply-history.ts). All three predicates required: same
       -- source, same conversation, replied since the cutoff.
       AND NOT EXISTS (
         SELECT 1 FROM reply_history rh
         WHERE rh.source = '${sourceLiteral}'
           AND rh.conversation_key = r.conversation_key
           AND rh.last_replied_ts >= ?
       )
       ORDER BY received_count DESC, last_seen_ts DESC
       LIMIT ?`,
    )
    // adapter.source / adapter.*Sql are interpolated as SQL fragments above;
    // bind only literal values (counts, timestamps, limit).
    .all(minReceived, ageCutoffTs, replyCutoffTs, replyCutoffTs, limit);

  return rows.map((r) => ({
    source: adapter.source,
    conversation_key: r.conversation_key,
    match: JSON.parse(r.match_json) as FilterRuleMatch,
    received_count: r.received_count,
    first_seen_ts: r.first_seen_ts,
    last_seen_ts: r.last_seen_ts,
    sample_subject: r.sample_subject,
  }));
}
