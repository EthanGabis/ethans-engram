// Single source of truth for the PENDING REVIEW candidate list.
//
// Both the briefing (snapshot.ts) and the hide-command (filter-decide.ts) read
// from here, so a NAME shown in the briefing is exactly the name the command
// accepts. Runs drift detection across every source, drops conversations the
// user already filtered or dismissed, and sorts worst-first. Does NOT cap —
// callers cap (the briefing shows the top few; filter-decide needs all of them
// to resolve a name).

import type { Database } from "bun:sqlite";
import {
  loadConfig,
  getFilterRules,
  isDismissed,
  ruleKey,
  type FilterRuleMatch,
} from "../../config";
import { runDriftDetection } from "../../events/drift";
import { gmailDriftAdapter } from "../../connectors/gmail/drift";

export interface NamedCandidate {
  source: string;
  conversation_key: string;
  match: FilterRuleMatch;
  /** Human-readable name: the sender email. */
  display: string;
  received_count: number;
  sample_subject: string | null;
  last_seen_ts: number;
}

export function listPendingCandidates(
  db: Database,
  now: number,
  opts: { excludeResolved?: boolean } = {},
): NamedCandidate[] {
  // The briefing excludes chats already filtered/dismissed (don't re-surface).
  // filter-decide passes excludeResolved:false so it can still RESOLVE — and
  // idempotently re-apply — a decision on a chat that's already been acted on.
  const excludeResolved = opts.excludeResolved !== false;
  const cfg = loadConfig();
  const rulesByKey = new Set(getFilterRules(cfg).map(ruleKey));

  const candidates = runDriftDetection(db, gmailDriftAdapter, { nowTs: now });

  return candidates
    .filter((c) => {
      if (!excludeResolved) return true;
      const candidateKey = `${c.source}:${c.match.kind}:${c.match.value.toLowerCase()}`;
      if (rulesByKey.has(candidateKey)) return false;
      if (isDismissed(cfg, c.source, c.conversation_key)) return false;
      return true;
    })
    .map((c) => ({
      source: c.source,
      conversation_key: c.conversation_key,
      match: c.match,
      display: c.conversation_key,
      received_count: c.received_count,
      sample_subject: c.sample_subject,
      last_seen_ts: c.last_seen_ts,
    }))
    .sort((a, b) => b.received_count - a.received_count);
}

/**
 * Find the candidate the user means. Matches by display NAME (what the agent
 * showed the user — case-insensitive) OR by raw conversation key (back-compat
 * for scripts). Returns null when nothing matches.
 */
export function findCandidate(
  candidates: NamedCandidate[],
  keyOrName: string,
): NamedCandidate | null {
  const needle = keyOrName.trim().toLowerCase();
  return (
    candidates.find(
      (c) =>
        c.display.toLowerCase() === needle ||
        c.conversation_key.toLowerCase() === needle,
    ) ?? null
  );
}
