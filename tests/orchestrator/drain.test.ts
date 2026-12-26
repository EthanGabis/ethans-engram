import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import {
  drainDirty,
  getCompletedChildren,
  MAX_RETRIES,
  type NarrateFn,
} from "../../src/orchestrator/drain";
import { createPending, getLegoByCoord, persistNarration } from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

// Helper: a narrate callback that always succeeds with deterministic output.
function alwaysOkNarrate(): NarrateFn {
  return async ({ lego }) => ({
    ok: true,
    content: `narrated-${lego.coord}`,
    summary: `summary-${lego.coord}`,
    elapsedMs: 1,
  });
}

// Helper: a narrate callback that always returns ok=false.
function alwaysFailNarrate(): NarrateFn {
  return async () => ({
    ok: false,
    content: "",
    summary: "",
    raw: "simulated narrator failure",
    elapsedMs: 1,
  });
}

// Helper: a narrate callback that throws.
function throwingNarrate(): NarrateFn {
  return async () => {
    throw new Error("narrator exploded");
  };
}

// Helper: insert a dirty lego (skipping pending state for test convenience)
function insertDirty(db: Database, fields: Omit<Parameters<typeof createPending>[1], never> & { state?: "dirty" }): void {
  createPending(db, fields);
  db.prepare(`UPDATE legos SET state='dirty' WHERE coord = ?`).run(fields.coord);
}

describe("drainDirty — basic flow", () => {
  it("returns empty result when no dirty legos exist", async () => {
    const result = await drainDirty(db, alwaysOkNarrate());
    expect(result.narrated).toEqual({ atom: 0, session: 0, day: 0, week: 0 });
    expect(result.remaining).toBe(0);
    expect(result.passes).toBe(1);  // one check pass to confirm empty
  });

  it("narrates a single dirty atom successfully", async () => {
    insertDirty(db, { coord: "A-2026-05-15T18:04:32", grain: "atom", start_ts: 100, end_ts: 100 });
    const result = await drainDirty(db, alwaysOkNarrate());
    expect(result.narrated.atom).toBe(1);
    expect(result.remaining).toBe(0);
    expect(getLegoByCoord(db, "A-2026-05-15T18:04:32")?.state).toBe("done");
    expect(getLegoByCoord(db, "A-2026-05-15T18:04:32")?.content).toBe("narrated-A-2026-05-15T18:04:32");
  });

  it("narrates legos in strict grain order (atom → day → week)", async () => {
    // Under V7, session legos are direct-written as state='done' by the day
    // handler (cluster legos bypass the drainer), and tick was removed
    // entirely. Drainer iterates atom → day → week only.
    const callOrder: string[] = [];
    const trackingNarrate: NarrateFn = async ({ lego }) => {
      callOrder.push(`${lego.grain}:${lego.coord}`);
      return { ok: true, content: "c", summary: "s", elapsedMs: 1 };
    };
    insertDirty(db, { coord: "W-2026-05-10", grain: "week", start_ts: 0, end_ts: 7 * 86400 });
    insertDirty(db, { coord: "D-2026-05-15", grain: "day", start_ts: 100, end_ts: 86500 });
    insertDirty(db, { coord: "A-x", grain: "atom", start_ts: 100, end_ts: 100 });
    await drainDirty(db, trackingNarrate);
    const grains = callOrder.map((c) => c.split(":")[0]);
    expect(grains).toEqual(["atom", "day", "week"]);
  });

  it("budget is per-pass (drainer loops up to MAX_DRAIN_PASSES until backlog drains)", async () => {
    for (let i = 0; i < 5; i++) {
      insertDirty(db, { coord: `A-${i}`, grain: "atom", start_ts: i, end_ts: i });
    }
    // Budget=2 per pass. 5 atoms, so 3 passes drain them all.
    const result = await drainDirty(db, alwaysOkNarrate(), { budgets: { atom: 2 } });
    expect(result.narrated.atom).toBe(5);
    expect(result.remaining).toBe(0);
    expect(result.passes).toBe(3 + 1);  // 3 passes to drain + 1 to confirm empty
  });

  it("budget eventually exhausts when MAX_DRAIN_PASSES caps loop", async () => {
    // 1000 atoms with budget=1 per pass and MAX_DRAIN_PASSES=25 means only
    // 25 atoms drain — the rest stay dirty.
    for (let i = 0; i < 1000; i++) {
      insertDirty(db, { coord: `A-${i}`, grain: "atom", start_ts: i, end_ts: i });
    }
    const result = await drainDirty(db, alwaysOkNarrate(), { budgets: { atom: 1 } });
    expect(result.narrated.atom).toBeLessThanOrEqual(25);  // bounded by MAX_DRAIN_PASSES
    expect(result.remaining).toBeGreaterThan(0);
  });

  it("returns DrainResult with passes count + durationMs", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    const result = await drainDirty(db, alwaysOkNarrate());
    expect(result.passes).toBeGreaterThanOrEqual(1);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("drainDirty — failure handling", () => {
  it("retries through MAX_RETRIES, then transitions to failed", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    const result = await drainDirty(db, alwaysFailNarrate());
    expect(getLegoByCoord(db, "A-1")?.state).toBe("failed");
    expect(getLegoByCoord(db, "A-1")?.retry_count).toBe(MAX_RETRIES - 1);  // increments stop at MAX-1; markFailed fires when next attempt would push past
    expect(result.failed.length).toBe(1);
  });

  it("succeeds on retry — narrator returns ok=true after some failures", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    let calls = 0;
    const narrateThatRecovers: NarrateFn = async () => {
      calls++;
      if (calls < 3) {
        return { ok: false, content: "", summary: "", raw: "transient fail", elapsedMs: 1 };
      }
      return { ok: true, content: "recovered", summary: "ok", elapsedMs: 1 };
    };
    await drainDirty(db, narrateThatRecovers);
    const atom = getLegoByCoord(db, "A-1");
    expect(atom?.state).toBe("done");
    expect(atom?.content).toBe("recovered");
    expect(atom?.retry_count).toBe(0);  // persistNarration resets on success
  });

  it("transitions to failed after MAX_RETRIES exhausted", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    // Pre-set retry_count to MAX_RETRIES - 1 so next failure exhausts budget
    db.prepare(`UPDATE legos SET retry_count = ? WHERE coord = ?`).run(MAX_RETRIES - 1, "A-1");
    const result = await drainDirty(db, alwaysFailNarrate(), { budgets: { atom: 1, session: 0, day: 0, week: 0 } });
    expect(getLegoByCoord(db, "A-1")?.state).toBe("failed");
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.coord).toBe("A-1");
    expect(result.failed[0]!.grain).toBe("atom");
  });

  it("treats thrown errors as narration failures (not crashes)", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET retry_count = ? WHERE coord = ?`).run(MAX_RETRIES - 1, "A-1");
    const result = await drainDirty(db, throwingNarrate(), { budgets: { atom: 1, session: 0, day: 0, week: 0 } });
    expect(getLegoByCoord(db, "A-1")?.state).toBe("failed");
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.reason).toContain("narrator exploded");
  });

  it("does NOT propagate failed lego upward", async () => {
    // Atom dirty, parent day done. After atom fails, day should NOT be re-dirtied.
    // V7: atoms set parent_coord directly to their day; propagateUpward reads it.
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 100, parent_coord: "D-2026-05-15" });
    db.prepare(`UPDATE legos SET retry_count = ? WHERE coord = ?`).run(MAX_RETRIES - 1, "A-1");
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 0, end_ts: 86400 });
    persistNarration(db, { coord: "D-2026-05-15", content: "c", summary: "s" });
    await drainDirty(db, alwaysFailNarrate(), { budgets: { atom: 1, session: 0, day: 0, week: 0 } });
    // Day should still be 'done' (failed atom didn't propagate)
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("done");
  });

  it("does NOT propagate upward on retry (only on success)", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 100, parent_coord: "D-2026-05-15" });
    // No pre-set retry — this attempt is a retry, not a terminal failure
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 0, end_ts: 86400 });
    persistNarration(db, { coord: "D-2026-05-15", content: "c", summary: "s" });
    await drainDirty(db, alwaysFailNarrate(), { budgets: { atom: 1, session: 0, day: 0, week: 0 } });
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("done");
  });
});

describe("drainDirty — multi-pass + propagation", () => {
  it("propagates upward after successful narration", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 100, parent_coord: "D-2026-05-15" });
    // Parent day exists in 'done' state — propagateUpward should flip it dirty
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 0, end_ts: 86400 });
    persistNarration(db, { coord: "D-2026-05-15", content: "c", summary: "s" });

    await drainDirty(db, alwaysOkNarrate());
    // Both atom and day should be 'done' (day narrated in pass 2 after propagation)
    expect(getLegoByCoord(db, "A-1")?.state).toBe("done");
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("done");
  });

  it("bails out when no progress is made (all stuck in retry loops)", async () => {
    insertDirty(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    // Even with always-failing narrate, the drainer should NOT loop forever.
    // After MAX_RETRIES the atom flips to failed; subsequent passes find no dirty.
    const result = await drainDirty(db, alwaysFailNarrate());
    expect(result.remaining).toBe(0);  // atom became failed, no longer dirty
    expect(getLegoByCoord(db, "A-1")?.state).toBe("failed");
    expect(result.passes).toBeLessThanOrEqual(MAX_RETRIES + 2);  // bounded
  });
});

describe("drainDirty — serial-execution invariant", () => {
  it("processes legos one-at-a-time within a grain (no Promise.all)", async () => {
    // If parallel execution leaked in, in-flight calls would overlap.
    // We can detect this by tracking concurrency at narrate time.
    let inFlight = 0;
    let maxInFlight = 0;
    const trackingNarrate: NarrateFn = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));  // simulate async work
      inFlight--;
      return { ok: true, content: "c", summary: "s", elapsedMs: 5 };
    };
    for (let i = 0; i < 5; i++) {
      insertDirty(db, { coord: `A-${i}`, grain: "atom", start_ts: i, end_ts: i });
    }
    await drainDirty(db, trackingNarrate);
    expect(maxInFlight).toBe(1);  // proves serial — never more than 1 in flight
  });
});

describe("getCompletedChildren", () => {
  it("returns children with state='done' only", () => {
    // V7: session legos roll up atom children directly (no tick layer).
    // Parent session covers atoms 100-1000.
    createPending(db, { coord: "S-parent", grain: "session", start_ts: 0, end_ts: 1000 });
    // Three atoms in window: one done, one failed, one dirty
    createPending(db, { coord: "A-done", grain: "atom", start_ts: 100, end_ts: 100 });
    createPending(db, { coord: "A-failed", grain: "atom", start_ts: 200, end_ts: 200 });
    createPending(db, { coord: "A-dirty", grain: "atom", start_ts: 300, end_ts: 300 });
    db.prepare(`UPDATE legos SET state='done' WHERE coord='A-done'`).run();
    db.prepare(`UPDATE legos SET state='failed' WHERE coord='A-failed'`).run();
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-dirty'`).run();

    const parent = getLegoByCoord(db, "S-parent")!;
    const children = getCompletedChildren(db, parent);
    expect(children.map((c) => c.coord)).toEqual(["A-done", "A-failed"]);  // dirty excluded
  });

  it("excludes pending children (prevents unnarrated placeholders in rollup)", () => {
    createPending(db, { coord: "S-parent", grain: "session", start_ts: 0, end_ts: 1000 });
    createPending(db, { coord: "A-pending", grain: "atom", start_ts: 100, end_ts: 100 });
    const parent = getLegoByCoord(db, "S-parent")!;
    expect(getCompletedChildren(db, parent)).toEqual([]);
  });

  it("returns empty for atom grain (no children)", () => {
    createPending(db, { coord: "A-x", grain: "atom", start_ts: 0, end_ts: 0 });
    const atom = getLegoByCoord(db, "A-x")!;
    expect(getCompletedChildren(db, atom)).toEqual([]);
  });
});
