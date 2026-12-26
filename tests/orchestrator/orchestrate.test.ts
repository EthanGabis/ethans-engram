import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { orchestrate } from "../../src/orchestrator/index";
import { createPending } from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";
import type { NarrateFn } from "../../src/orchestrator/drain";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

const okNarrate: NarrateFn = async ({ lego }) => ({
  ok: true,
  content: `c-${lego.coord}`,
  summary: `s-${lego.coord}`,
  elapsedMs: 1,
});

// Stub identity/userContext to skip real hydration
const stubOpts = {
  identityOverride: { primary: { email: "test@test", display_name: "Test" }, aliases: [] },
  userContextOverride: "test user",
};

describe("orchestrate — composition", () => {
  it("returns zero-result when nothing dirty AND nothing newly closed", async () => {
    const result = await orchestrate(db, okNarrate, Math.floor(Date.now() / 1000), stubOpts);
    expect(result.narrated).toEqual({ atom: 0, session: 0, day: 0, week: 0 });
    expect(result.passes).toBe(0);
    expect(result.remaining).toBe(0);
  });

  it("closes pending windows before draining", async () => {
    // Create a pending atom whose gap has expired (relative to asOf)
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 100, gap_sec: 60 });
    const result = await orchestrate(db, okNarrate, 200, stubOpts);  // asOf=200 > 100+60
    expect(result.narrated.atom).toBe(1);
  });

  it("drains existing dirty legos without re-running closeReadyWindows narration", async () => {
    // Atom already dirty (skip closeReadyWindows path)
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();
    const result = await orchestrate(db, okNarrate, 1000, stubOpts);
    expect(result.narrated.atom).toBe(1);
  });

  it("hydrates identity / userContext only when there's work", async () => {
    // No dirty, no pending-to-close — orchestrate should early-exit without
    // calling identity hydration. Use a narrate that throws to detect calls.
    const throwingNarrate: NarrateFn = async () => {
      throw new Error("should not be called");
    };
    const result = await orchestrate(db, throwingNarrate, 1000, stubOpts);
    expect(result.passes).toBe(0);  // proves no drain ran
  });

  it("passes asOf through to closeReadyWindows", async () => {
    // Two atoms — one ready (gap expired by asOf), one not ready
    createPending(db, { coord: "A-ready",  grain: "atom", start_ts: 0,    end_ts: 100, gap_sec: 60 });
    createPending(db, { coord: "A-future", grain: "atom", start_ts: 1000, end_ts: 1000, gap_sec: 60 });
    const result = await orchestrate(db, okNarrate, 200, stubOpts);  // asOf=200, A-ready closes, A-future stays pending
    expect(result.narrated.atom).toBe(1);
    expect(result.remaining).toBe(0);  // A-future still pending, not counted as dirty
  });
});
