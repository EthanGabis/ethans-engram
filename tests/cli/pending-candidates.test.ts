// listPendingCandidates is the single source of truth for "which conversations
// are pending review, and what is each one's human-readable NAME". The briefing
// (snapshot) and the hide-command (filter-decide) must both read from it, so a
// name shown in the briefing is exactly the name the command accepts. It runs
// drift detection for every source, drops already-filtered/dismissed ones,
// and sorts worst-first. It does NOT cap (callers cap).

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent } from "../../src/db";
import { listPendingCandidates, findCandidate, type NamedCandidate } from "../../src/cli/commands/pending-review";
import { resetConfigCache, addFilterRules, addFilterDismissed } from "../../src/config";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

let scratch: string;
let db: ReturnType<typeof openDb>;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-pcand-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache();
  db = openDb(join(scratch, "test.db"));
});
afterEach(() => {
  db.close();
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

function seedGmailSender(email: string, received: number, firstDaysAgo: number) {
  for (let i = 0; i < received; i++) {
    insertEvent(db, {
      ts: now - (firstDaysAgo - i) * DAY,
      source: "gmail",
      type: "email_received",
      payload: { sender: email, subject: "Deal", snippet: "..." },
      subjects: [],
    });
  }
}

describe("listPendingCandidates", () => {
  test("a Gmail sender's display is its email (already human-readable)", () => {
    seedGmailSender("news@deals.com", 4, 18);

    const out = listPendingCandidates(db, now);
    const c = out.find((x) => x.source === "gmail");

    expect(c).toBeDefined();
    expect(c!.display).toBe("news@deals.com");
  });

  test("excludes conversations already filtered or dismissed", async () => {
    seedGmailSender("club@cooking.com", 5, 20);
    seedGmailSender("news@deals.com", 4, 18);
    await addFilterRules([
      { source: "gmail", match: { kind: "sender_email", value: "club@cooking.com" }, added_ts: now },
    ]);
    await addFilterDismissed([{ source: "gmail", conversation_key: "news@deals.com", dismissed_ts: now }]);
    resetConfigCache();

    const out = listPendingCandidates(db, now);
    expect(out.length).toBe(0);
  });

  test("sorts worst-first by received count", () => {
    seedGmailSender("quiet@x.com", 3, 20);
    seedGmailSender("loud@x.com", 9, 20);

    const out = listPendingCandidates(db, now);
    expect(out[0]!.display).toBe("loud@x.com");
  });
});

describe("findCandidate", () => {
  const cands: NamedCandidate[] = [
    {
      source: "gmail",
      conversation_key: "club@cooking.com",
      match: { kind: "sender_email", value: "club@cooking.com" },
      display: "Cooking Club",
      received_count: 5,
      sample_subject: null,
      last_seen_ts: now,
    },
    {
      source: "gmail",
      conversation_key: "news@deals.com",
      match: { kind: "sender_email", value: "news@deals.com" },
      display: "news@deals.com",
      received_count: 4,
      sample_subject: null,
      last_seen_ts: now,
    },
  ];

  test("matches by display name", () => {
    expect(findCandidate(cands, "Cooking Club")?.conversation_key).toBe("club@cooking.com");
  });

  test("name match is case-insensitive", () => {
    expect(findCandidate(cands, "cooking club")?.conversation_key).toBe("club@cooking.com");
  });

  test("still matches by raw key (back-compat for scripts)", () => {
    expect(findCandidate(cands, "club@cooking.com")?.display).toBe("Cooking Club");
  });

  test("returns null when nothing matches", () => {
    expect(findCandidate(cands, "No Such Group")).toBeNull();
  });
});
