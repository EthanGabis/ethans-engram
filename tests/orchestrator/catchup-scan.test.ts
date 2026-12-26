import { describe, it, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../../src/db";
import { DEFAULT_CONFIG } from "../../src/config";
import {
  scoreGmailReview,
  finalHideRows,
  resolveUserEmails,
  type CatchupReview,
  type CatchupReviewRow,
} from "../../src/orchestrator/catchup-scan";

const NOW = 1_800_000_000;
const START = NOW - 7 * 86400;

function seedGmail(db: any, sender: string, count: number, withUnsub: boolean) {
  const ins = db.prepare(
    `INSERT INTO raw_events (ts, source, type, payload, natural_id) VALUES (?,?,?,?,?)`,
  );
  for (let i = 0; i < count; i++) {
    const payload: any = { sender, subject: `msg ${i}` };
    if (withUnsub) payload.list_unsubscribe = "<mailto:x>";
    ins.run(START + 100 + i, "gmail", "email_received", JSON.stringify(payload), `${sender}-${i}`);
  }
}

describe("scoreGmailReview", () => {
  it("scores stored gmail: score>=50 → auto_hidden; rows carry source+name+match; pure", () => {
    const dir = mkdtempSync(join(tmpdir(), "catchup-scan-"));
    const db = openDb(join(dir, "engram.db"));
    seedGmail(db, "bulk@spam.com", 12, true); // List-Unsubscribe ×12 → auto_hidden
    seedGmail(db, "status@notify.com", 8, false); // no unsub → not flagged

    const review = scoreGmailReview(db, {
      catchupStart: START,
      catchupEnd: NOW,
      catchupDays: 7,
      userEmails: ["me@x.com"],
      now: NOW,
    });

    expect(review.window.days).toBe(7);
    const bulk = review.auto_hidden.find((r) => r.name === "bulk@spam.com");
    expect(bulk).toBeDefined();
    expect(bulk!.source).toBe("gmail");
    expect(bulk!.match).toEqual({ kind: "sender_email", value: "bulk@spam.com" });
    expect(review.auto_hidden.some((r) => r.name === "status@notify.com")).toBe(false);
    db.close();
  });
});

// Review rows as the daemon's --full gate builds them.
const gmailRow = (name: string, score: number, count: number): CatchupReviewRow => ({
  source: "gmail", name, match: { kind: "sender_email", value: name.toLowerCase() }, score, count, sample_subject: "x",
});
describe("finalHideRows", () => {
  const review: CatchupReview = {
    generated_ts: NOW,
    window: { start: START, end: NOW, days: 7 },
    total_messages: 20,
    auto_hidden: [
      gmailRow("bulk@spam.com", 65, 12),
      gmailRow("rescue@real.com", 55, 8),
    ],
    borderline: [gmailRow("status@notify.com", 30, 138)],
  };

  it("accept (empty approval) hides everything proposed", () => {
    const keys = finalHideRows(review, {}).map((r) => `${r.source}:${r.match.value}`).sort();
    expect(keys).toEqual(["gmail:bulk@spam.com", "gmail:rescue@real.com"]);
  });

  it("unhide rescues a proposed row by NAME; hide promotes a borderline (case-insensitive)", () => {
    const names = finalHideRows(review, { unhide: ["Rescue@Real.com"], hide: ["status@notify.com"] }).map((r) => r.name);
    expect(names).toContain("bulk@spam.com");
    expect(names).not.toContain("rescue@real.com");
    expect(names).toContain("status@notify.com");
  });

});

describe("resolveUserEmails", () => {
  it("reads config primary email", () => {
    const cfg = { ...DEFAULT_CONFIG, user: { primary: { email: "ethan@x.com" }, timezone: "UTC" } } as any;
    expect(resolveUserEmails(cfg)).toContain("ethan@x.com");
  });
});
