// src/orchestrator/catchup-scan.ts
//
// Gmail spam scoring for the `--full` catchup review. Scores the STORED gmail
// events for the rebuild window (scanGmailFromDb — NOT the live IMAP scan) and
// returns a review: the senders engram PROPOSES to hide (score>=50) plus the
// borderline ones (20-49) the user may want to add.
//
// The `--full` catchup is ONE continuous process: it emits this review inline on
// stdout, waits for the agent's approval (accept / unhide / add), applies the
// final hide set, then continues narrating — no second command, no marker.
//
// Lives outside daemon.ts on purpose.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { scanGmailFromDb, type SenderRow } from "../connectors/gmail/scan";
import type { EngramConfig, FilterRuleMatch } from "../config";

const BORDERLINE_MIN = 20; // scoreSenderMap scale; <50 and >=20 = "consider"

export interface CatchupReviewRow {
  /** Which source this row is for — drives the FilterRule built on apply. */
  source: "gmail";
  /** Human name the agent shows the user — the gmail address. */
  name: string;
  /** Ready-to-apply filter match (gmail sender_email). INTERNAL. */
  match: FilterRuleMatch;
  /** Gmail 0-100 score. */
  score?: number;
  count: number;
  sample_subject: string;
}

export interface CatchupReview {
  generated_ts: number;
  window: { start: number; end: number; days: number };
  total_messages: number;
  /** score>=50 — engram PROPOSES to hide these; the user may rescue (unhide) any. */
  auto_hidden: CatchupReviewRow[];
  /** 20<=score<50 — not proposed; the user may add any to the hide set. */
  borderline: CatchupReviewRow[];
}

/** The agent's approval of a catchup review: adjustments to the proposed set,
 *  by NAME (gmail address). Empty ({}) = accept the proposal
 *  (hide everything in auto_hidden) as-is. */
export interface CatchupApproval {
  /** Names from auto_hidden the user wants to KEEP visible (don't hide). */
  unhide?: string[];
  /** Extra names (from borderline) the user wants to hide. */
  hide?: string[];
}

/** The gmail addresses that count as "us" for outbound/replied detection.
 *  Primary config email + the gmail account address from creds, if present. */
export function resolveUserEmails(config: EngramConfig): string[] {
  const out = new Set<string>();
  const primary = config.user?.primary?.email;
  if (primary) out.add(primary.toLowerCase());
  try {
    const credsPath =
      process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram", "gmail.creds.json");
    const creds = JSON.parse(readFileSync(credsPath, "utf8")) as { user?: string };
    if (creds.user) out.add(creds.user.toLowerCase());
  } catch {
    /* no creds file — primary email (or nothing) is fine */
  }
  return [...out];
}

function toReviewRow(s: SenderRow): CatchupReviewRow {
  return {
    source: "gmail",
    name: s.sender,
    match: { kind: "sender_email", value: s.sender.toLowerCase() },
    score: s.score,
    count: s.count,
    sample_subject: s.sample_subjects[0] ?? "",
  };
}

/** Score the window's stored gmail and return the review (NO side effects — no
 *  config writes). The daemon emits it, gets the agent's approval, then applies
 *  the final set with `finalHideSet`. */
export function scoreGmailReview(
  db: Database,
  opts: { catchupStart: number; catchupEnd: number; catchupDays: number; userEmails: string[]; now?: number },
): CatchupReview {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const report = scanGmailFromDb(db, { since: opts.catchupStart, userEmails: opts.userEmails, now });
  const autoHidden = report.senders.filter((s) => s.default_hide); // score >= 50
  const borderline = report.senders.filter((s) => !s.default_hide && s.score >= BORDERLINE_MIN);
  return {
    generated_ts: now,
    window: { start: opts.catchupStart, end: opts.catchupEnd, days: opts.catchupDays },
    total_messages: report.total_messages,
    auto_hidden: autoHidden.map(toReviewRow),
    borderline: borderline.map(toReviewRow),
  };
}

/** Resolve a review + the agent's approval into the FINAL rows to hide:
 *  (proposed auto_hidden minus `unhide`) plus any `borderline` rows the user
 *  explicitly added via `hide`. Matched by display NAME (what the agent showed
 *  the user), case-insensitive; de-duped by source+match. Each returned row
 *  carries its ready-to-apply `match`, so the caller builds the FilterRule. */
export function finalHideRows(review: CatchupReview, approval: CatchupApproval): CatchupReviewRow[] {
  const unhide = new Set((approval.unhide ?? []).map((s) => s.toLowerCase()));
  const hide = new Set((approval.hide ?? []).map((s) => s.toLowerCase()));
  const rowKey = (r: CatchupReviewRow) => `${r.source}:${r.match.kind}:${r.match.value.toLowerCase()}`;
  const out = new Map<string, CatchupReviewRow>();
  for (const r of review.auto_hidden) {
    if (!unhide.has(r.name.toLowerCase())) out.set(rowKey(r), r);
  }
  for (const r of review.borderline) {
    if (hide.has(r.name.toLowerCase())) out.set(rowKey(r), r);
  }
  return [...out.values()];
}
