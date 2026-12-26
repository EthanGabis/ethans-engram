import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { retryLego } from "../../src/cli/commands/retry";
import { createPending, getLegoByCoord, incrementRetryCount } from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

describe("retryLego — pure function", () => {
  it("resets a failed lego to dirty with retry_count=0", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    // Build it up to 'failed' state
    incrementRetryCount(db, "A-1");
    incrementRetryCount(db, "A-1");
    db.prepare(`UPDATE legos SET state='failed' WHERE coord='A-1'`).run();
    expect(getLegoByCoord(db, "A-1")?.retry_count).toBe(2);

    const result = retryLego(db, "A-1");
    expect(result.ok).toBe(true);
    expect(result.prevState).toBe("failed");
    expect(result.newState).toBe("dirty");

    const after = getLegoByCoord(db, "A-1");
    expect(after?.state).toBe("dirty");
    expect(after?.retry_count).toBe(0);
  });

  it("refuses to reset a 'dirty' lego (not failed)", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();
    const result = retryLego(db, "A-1");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("state is 'dirty'");
    // State unchanged
    expect(getLegoByCoord(db, "A-1")?.state).toBe("dirty");
  });

  it("refuses to reset a 'done' lego (not failed)", () => {
    createPending(db, { coord: "S-1", grain: "session", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='done', content='x', summary='y' WHERE coord='S-1'`).run();
    const result = retryLego(db, "S-1");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("state is 'done'");
  });

  it("refuses to reset a 'pending' lego (not failed)", () => {
    createPending(db, { coord: "S-1", grain: "session", start_ts: 0, end_ts: 0 });
    const result = retryLego(db, "S-1");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("state is 'pending'");
  });

  it("returns error for missing coord", () => {
    const result = retryLego(db, "X-does-not-exist");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not found");
  });

  it("does not affect other legos", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    createPending(db, { coord: "A-2", grain: "atom", start_ts: 100, end_ts: 100 });
    db.prepare(`UPDATE legos SET state='failed' WHERE coord='A-1'`).run();
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-2'`).run();
    retryLego(db, "A-1");
    expect(getLegoByCoord(db, "A-1")?.state).toBe("dirty");
    expect(getLegoByCoord(db, "A-2")?.state).toBe("dirty");  // unchanged
  });

  it("preserves stats/content/summary on reset", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0, stats: '{"event_ids":[1,2,3]}' });
    db.prepare(`UPDATE legos SET state='failed', content='partial', summary='also partial' WHERE coord='A-1'`).run();
    retryLego(db, "A-1");
    const after = getLegoByCoord(db, "A-1");
    expect(after?.stats).toContain("event_ids");
    expect(after?.content).toBe("partial");  // not cleared — next narration overwrites
    expect(after?.summary).toBe("also partial");
  });
});
