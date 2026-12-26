// Auto-logging of agent reads. The CLI inserts an `agent_read` event for
// every dispatched verb that isn't in AUTOLOG_EXEMPT. The HTTP server does not
// log: its reads come from a person who looks at the web page.
//
// Two exports drive this:
//   AUTOLOG_EXEMPT  — verbs that NEVER log (writes, ops, setup verbs)
//   KIND_BY_CMD     — classification of every logged verb. The CI guard
//                     test in tests/verbs/kind-coverage.test.ts asserts
//                     every dispatched verb is in one set or the other,
//                     so a new verb fails CI until classified.

import type { Database } from "bun:sqlite";
import { insertEvent } from "../db";
import { nowSeconds } from "../clock";
import { NOTE_TYPES } from "../events/predicates";

export type AutoLogKind = "lego_read" | "search" | "coverage" | "stats" | "other";

// Verbs that must NOT auto-log as reads (writes, daemon ops, setup verbs).
// Mirrors the historical AUTOLOG_EXEMPT in src/cli/index.ts. Single source
// of truth so the CLI and the kind-coverage CI guard stay in sync.
export const AUTOLOG_EXEMPT: ReadonlySet<string> = new Set<string>([
  "note", "skill", "config", "init", "help", "stats", "coverage", "status",
  "ingest", "adapter", "narrate", "snapshot",
  "install-hook", "uninstall-hook",
  // Control-panel readout (daemon/connectors/config, secret-masked) + config
  // write + name-keyed spam triage — ops/admin surfaces, not memory reads.
  "system", "set", "review",
  "-h", "--help",
  // Setup / ops verbs that don't read engram state
  "auth", "catchup", "doctor", "connect", "disconnect", "archive",
  "version", "--version", "-v",
  "daemon",
  // HTTP server — never logs the meta-verb itself
  "serve",
  // Backfill ops
  "backfill-active", "backfill-reply-history",
  // Spam-filter onboarding ops (read raw_events / IMAP, write to config; not memory reads)
  "scan", "review-filters",
  // Filter maintenance — reverses a dismissal, not a memory read
  "filter-undismiss",
  // Drift resolution — writes a rule or a dismissal, not a memory read
  "filter-decide",
  // Filter maintenance — writes/removes a rule, not a memory read
  "filter-set",
  // UI aggregate reads. They are human page-data loads, not agent lego reads.
  "window", "lifeline", "convergence",
  // Sub-verb writes
  ...NOTE_TYPES,
]);

// Classification of every logged verb. Anchor for ref-capture lives on
// "lego_read" — those reads carry usable refs. Search/coverage/stats are
// observability and don't anchor refs but still get auto-logged so the
// reciprocity counter and breadcrumb can see them.
export const KIND_BY_CMD: Readonly<Record<string, AutoLogKind>> = {
  // Lego reads — anchor for auto-ref capture
  today: "lego_read",
  yesterday: "lego_read",
  "this-week": "lego_read",
  "last-week": "lego_read",
  week: "lego_read",
  day: "lego_read",
  session: "lego_read",
  sessions: "lego_read",
  prev: "lego_read",
  next: "lego_read",
  // Search
  search: "search",
  find: "search",
  map: "search",
  last: "search",
  // Stats / coverage (also exempt above — defensive duplication, harmless)
  // (kept here so an explicit re-classification if exempt is loosened
  // doesn't require re-finding the verb)
  // Subjects, raw, list, snapshot — observability, not lego reads
  subject: "other",
  subjects: "other",
  raw: "other",
  events: "other",
  list: "other",
  dirty: "other",
  // Range queries — multi-day window, doesn't anchor on a single lego.
  // Logged so reciprocity counts but excluded from lego-read anchor.
  range: "other",
};

/**
 * Classify a `cmd` token into an autolog kind. Pattern matches four layers:
 *
 *   1. Exact match in KIND_BY_CMD (verb names like "today", "search", etc).
 *   2. Legacy coord-shaped tokens (`D-YYYY-MM-DD`, `W-YYYY-MM-DD`, `S-<ts>`)
 *      → "lego_read". When the logged cmd is the user's input
 *      coord ("D-2026-04-26") rather than the verb name ("lego"), this
 *      branch keeps autoref capture working without enumerating every coord.
 *   3. N-day / N-week shorthands (`3d`, `2w`) → "lego_read", same reasoning.
 *   4. Dotted date-coords (`8.6.2026`, `8.6.2026.1.2`, `W.8.6.2026`)
 *      → "lego_read". The new tree interface uses this form; without this
 *      branch `engram note` auto-link fails after a dotted-coord read
 *      (getLastReadContext's kind='lego_read' filter would drop them).
 *
 * Anything else falls to "other" — written but excluded from the
 * `kind='lego_read'` filter in getLastReadContext.
 */
export function classifyKind(cmd: string): AutoLogKind {
  if (KIND_BY_CMD[cmd]) return KIND_BY_CMD[cmd];
  if (/^[DWST]-/.test(cmd)) return "lego_read";
  if (/^\d+[dw]$/.test(cmd)) return "lego_read";
  // Dotted date-coords: `D.M.YYYY` optionally with `.path` segments,
  // or `W.D.M.YYYY` (week prefix). These are the new tree-interface form.
  if (/^\d{1,2}\.\d{1,2}\.\d{4}(\.\d+)*$/.test(cmd)) return "lego_read";
  if (/^W\.\d{1,2}\.\d{1,2}\.\d{4}$/.test(cmd)) return "lego_read";
  return "other";
}

export function maybeLogAgentRead(
  db: Database,
  cmd: string,
  args: string[],
  sessionId: string,
): void {
  if (AUTOLOG_EXEMPT.has(cmd)) return;
  const note_id = `r_${Date.now().toString(36)}`;
  const kind = classifyKind(cmd);

  insertEvent(db, {
    ts: nowSeconds(),
    source: "agent",
    type: "agent_read",
    payload: {
      cmd: cmd || "(bare)",
      args,
      note_id,
      kind,
      session_id: sessionId,
    },
    subjects: [],
  });
}
