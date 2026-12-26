// Anti-pestering invariants (Task 7.5). These tests codify the rules the
// surface MUST uphold so the system never asks the user the same question
// twice without justification:
//
//   1. PENDING REVIEW caps at 3 even when many candidates qualify.
//   2. Dismissed conversations don't re-surface (no TTL).
//   3. Filtered conversations don't re-surface (the rule excludes the
//      candidate set in the snapshot composer).
//   4. filter-decide is idempotent — calling it twice with the same key
//      writes one row, not two.
//
// Coverage of the cap itself comes from running buildSnapshotData against a
// DB seeded with >3 drift candidates and asserting the resulting
// pending_reviews array length.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent } from "../../src/db";
import { buildSnapshotData } from "../../src/cli/commands/snapshot";
import { runFilterDecide } from "../../src/cli/commands/filter-decide";
import { runFilterUndismiss } from "../../src/cli/commands/filter-undismiss";
import {
  addFilterDismissed,
  loadConfig,
  resetConfigCache,
} from "../../src/config";

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-pester-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache();
});
afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

const DAY = 86400;
// buildSnapshotData reads real db state, including isEmptyDb (which counts
// raw_events). Pin "now" to a value that lets us seed events 14-30 days ago.
function realNow(): number {
  return Math.floor(Date.now() / 1000);
}

function seedSender(
  db: any,
  sender: string,
  countEvents: number,
  baseDaysAgo: number = 30,
): void {
  const now = realNow();
  for (let i = 0; i < countEvents; i++) {
    insertEvent(db, {
      ts: now - (baseDaysAgo - i) * DAY,
      source: "gmail",
      type: "email_received",
      payload: { sender, subject: `m${i}`, message_id: `${sender}-${i}` },
      subjects: [],
    });
  }
}

describe("anti-pestering invariants", () => {
  test("invariant 1: PENDING REVIEW caps at 3 even when 10 candidates qualify", () => {
    const db = openDb(":memory:");
    for (let s = 0; s < 10; s++) {
      seedSender(db, `noise${s}@x.com`, 4, 28 - s);
    }
    const data = buildSnapshotData(db, realNow());
    expect(data.pending_reviews.length).toBeLessThanOrEqual(3);
    expect(data.pending_reviews.length).toBe(3);
  });

  test("invariant 1: candidates are sorted by received_count desc", () => {
    const db = openDb(":memory:");
    seedSender(db, "small@x.com", 3, 25);
    seedSender(db, "medium@x.com", 5, 27);
    seedSender(db, "large@x.com", 8, 29);
    seedSender(db, "huge@x.com", 12, 30);
    const data = buildSnapshotData(db, realNow());
    expect(data.pending_reviews[0]!.received_count).toBeGreaterThanOrEqual(
      data.pending_reviews[1]!.received_count,
    );
    expect(data.pending_reviews[1]!.received_count).toBeGreaterThanOrEqual(
      data.pending_reviews[2]!.received_count,
    );
    // The smallest qualifying candidate gets pushed out.
    const values = data.pending_reviews.map((p) => p.match.value);
    expect(values).not.toContain("small@x.com");
  });

  test("invariant 2: dismissed conversations don't re-surface", async () => {
    const db = openDb(":memory:");
    seedSender(db, "dismissed@x.com", 5, 27);
    await addFilterDismissed([
      {
        source: "gmail",
        conversation_key: "dismissed@x.com",
        dismissed_ts: realNow(),
      },
    ]);
    resetConfigCache();
    const data = buildSnapshotData(db, realNow());
    expect(
      data.pending_reviews.some((p) => p.conversation_key === "dismissed@x.com"),
    ).toBe(false);
  });

  test("invariant 3: filtered conversations don't re-surface", async () => {
    const db = openDb(":memory:");
    seedSender(db, "filtered@x.com", 5, 27);
    // Run filter-decide yes — writes the rule into config.
    // cascade:false avoids the inline ollama cascade (default since Fix 2b);
    // this test asserts re-surface invariant, not narration.
    await runFilterDecide({
      source: "gmail",
      key: "filtered@x.com",
      decision: "yes",
      cascade: false,
      _db: db,
    });
    resetConfigCache();
    const data = buildSnapshotData(db, realNow());
    expect(
      data.pending_reviews.some((p) => p.conversation_key === "filtered@x.com"),
    ).toBe(false);
  });

  test("invariant 4: filter-decide yes is idempotent (one rule per (source,key))", async () => {
    const db = openDb(":memory:");
    seedSender(db, "idem@x.com", 5, 27);
    await runFilterDecide({
      source: "gmail",
      key: "idem@x.com",
      decision: "yes",
      cascade: false, // see comment above re: ollama avoidance
      _db: db,
    });
    await runFilterDecide({
      source: "gmail",
      key: "idem@x.com",
      decision: "yes",
      cascade: false,
      _db: db,
    });
    resetConfigCache();
    expect(loadConfig().filter_rules).toHaveLength(1);
  });

  test("invariant 4: filter-decide no is idempotent", async () => {
    const db = openDb(":memory:");
    seedSender(db, "idem-no@x.com", 5, 27);
    await runFilterDecide({
      source: "gmail",
      key: "idem-no@x.com",
      decision: "no",
      _db: db,
    });
    await runFilterDecide({
      source: "gmail",
      key: "idem-no@x.com",
      decision: "no",
      _db: db,
    });
    resetConfigCache();
    const cfg = loadConfig();
    const dismissals = (cfg.filter_dismissed ?? []).filter(
      (d) => d.conversation_key === "idem-no@x.com",
    );
    expect(dismissals).toHaveLength(1);
  });

  test("filter-undismiss round-trips: dismissed sender can resurface after un-dismiss", async () => {
    const db = openDb(":memory:");
    seedSender(db, "comeback@x.com", 5, 27);
    await runFilterDecide({
      source: "gmail",
      key: "comeback@x.com",
      decision: "no",
      _db: db,
    });
    resetConfigCache();
    let data = buildSnapshotData(db, realNow());
    expect(
      data.pending_reviews.some((p) => p.conversation_key === "comeback@x.com"),
    ).toBe(false);
    await runFilterUndismiss({ source: "gmail", key: "comeback@x.com" });
    resetConfigCache();
    data = buildSnapshotData(db, realNow());
    expect(
      data.pending_reviews.some((p) => p.conversation_key === "comeback@x.com"),
    ).toBe(true);
  });
});
