// Drift detection tests — verify the rule fires only when ALL gates pass and
// that adapter SQL composes correctly for gmail (sender_email key).

import { describe, expect, test } from "bun:test";
import { openDb, insertEvent } from "../../src/db";
import { upsertReplyHistory } from "../../src/db/reply-history";
import { runDriftDetection } from "../../src/events/drift";
import { gmailDriftAdapter } from "../../src/connectors/gmail/drift";

const NOW = 2_000_000_000;
const DAY = 86400;

function gm(db: any, ts: number, sender: string, type = "email_received", subj = "x") {
  insertEvent(db, {
    ts,
    source: "gmail",
    type,
    payload: { sender, subject: subj, to: ["me@x"], message_id: `m${ts}-${sender}-${type}` },
    subjects: [],
  });
}

describe("runDriftDetection — gmail", () => {
  test("surfaces sender with >=3 received, >=14d old, no reply", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 5; i++) gm(db, NOW - 30 * DAY + i * DAY, "news@substack.com");
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out).toHaveLength(1);
    expect(out[0]!.match).toEqual({ kind: "sender_email", value: "news@substack.com" });
    expect(out[0]!.received_count).toBe(5);
  });

  test("does NOT surface if user has replied via email_sent", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 5; i++) gm(db, NOW - 30 * DAY + i * DAY, "boss@work.com");
    gm(db, NOW - 10 * DAY, "boss@work.com", "email_sent");
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out).toHaveLength(0);
  });

  test("does NOT surface if reply_history has a recent reply", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 5; i++) gm(db, NOW - 30 * DAY + i * DAY, "friend@x.com");
    upsertReplyHistory(db, "gmail", "friend@x.com", NOW - 10 * DAY);
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out).toHaveLength(0);
  });

  test("does NOT surface if first msg is <14d old", () => {
    const db = openDb(":memory:");
    // History reaches back 30 days so the global gate passes, but the noisy
    // sender's first message is only 7 days old.
    gm(db, NOW - 30 * DAY, "veteran@x.com");
    for (let i = 0; i < 5; i++) gm(db, NOW - 7 * DAY + i * 3600, "fresh@x.com");
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out.map((c) => c.match.value)).not.toContain("fresh@x.com");
  });

  test("does NOT surface if count <3", () => {
    const db = openDb(":memory:");
    // Pad history depth so the global gate passes.
    gm(db, NOW - 30 * DAY, "veteran@x.com");
    gm(db, NOW - 20 * DAY, "rare@x.com");
    gm(db, NOW - 18 * DAY, "rare@x.com");
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out.map((c) => c.match.value)).not.toContain("rare@x.com");
  });

  test("graceful degrade: <14d history => empty (fixed cooldown, no adaptation)", () => {
    // Shallow history (5d) is below the 14d default, so nothing surfaces.
    const db = openDb(":memory:");
    for (let i = 0; i < 5; i++) gm(db, NOW - 5 * DAY + i * 3600, "news@x.com");
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW });
    expect(out).toHaveLength(0);
  });

  test("respects limit", () => {
    const db = openDb(":memory:");
    for (let s = 0; s < 5; s++) {
      const sender = `noise${s}@x.com`;
      for (let i = 0; i < 4; i++) gm(db, NOW - 20 * DAY + i * DAY + s, sender);
    }
    const out = runDriftDetection(db, gmailDriftAdapter, { nowTs: NOW, limit: 2 });
    expect(out).toHaveLength(2);
  });
});

