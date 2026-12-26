import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import {
  createPending,
  transitionToDirty,
  persistNarration,
  markFailed,
  incrementRetryCount,
  getLegoByCoord,
  existsLego,
  getDirtyLegos,
  getDirtyDayWindows,
  countDirty,
} from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

describe("createPending", () => {
  it("inserts a pending lego row", () => {
    createPending(db, { coord: "A-2026-05-15T18:04:32", grain: "atom", start_ts: 100, end_ts: 100 });
    const row = getLegoByCoord(db, "A-2026-05-15T18:04:32");
    expect(row?.state).toBe("pending");
    expect(row?.retry_count).toBe(0);
  });

  it("stores stats, gap_sec, scope_key when provided", () => {
    createPending(db, {
      coord: "A-2026-05-15T18:04:32",
      grain: "atom",
      start_ts: 100,
      end_ts: 100,
      stats: JSON.stringify({ event_ids: [1, 2] }),
      gap_sec: 900,
      scope_key: "claude|sess1",
    });
    const row = getLegoByCoord(db, "A-2026-05-15T18:04:32");
    expect(row?.gap_sec).toBe(900);
    expect(row?.scope_key).toBe("claude|sess1");
    expect(JSON.parse(row?.stats ?? "{}")).toEqual({ event_ids: [1, 2] });
  });

  it("rejects invalid grain via CHECK constraint", () => {
    expect(() => createPending(db, { coord: "X-1", grain: "invalid" as never, start_ts: 0, end_ts: 0 })).toThrow();
  });

  it("round-trips parent_coord when provided", () => {
    // Phase 1.5: createPending now accepts parent_coord. Phase 3's state-machine
    // will start passing it (a cluster pointing at its day, etc.); this test
    // just confirms the helper persists what it receives and getLegoByCoord
    // reads it back via SELECT *.
    createPending(db, {
      coord: "C-2026-05-22T18:00",
      grain: "session",
      start_ts: 100,
      end_ts: 200,
      parent_coord: "D-2026-05-22",
    });
    const row = getLegoByCoord(db, "C-2026-05-22T18:00");
    expect(row?.parent_coord).toBe("D-2026-05-22");
  });
});

describe("transitionToDirty", () => {
  it("flips pending → dirty", () => {
    createPending(db, { coord: "S-2026-05-15T17:30", grain: "session", start_ts: 100, end_ts: 1000 });
    expect(transitionToDirty(db, "S-2026-05-15T17:30")).toBe(1);
    expect(getLegoByCoord(db, "S-2026-05-15T17:30")?.state).toBe("dirty");
  });

  it("flips done → dirty (re-narrate)", () => {
    createPending(db, { coord: "S-2026-05-15T20:55", grain: "session", start_ts: 0, end_ts: 0 });
    persistNarration(db, { coord: "S-2026-05-15T20:55", content: "x", summary: "x" });
    expect(transitionToDirty(db, "S-2026-05-15T20:55")).toBe(1);
    expect(getLegoByCoord(db, "S-2026-05-15T20:55")?.state).toBe("dirty");
  });

  it("returns 0 for non-existent coord", () => {
    expect(transitionToDirty(db, "X-fake")).toBe(0);
  });

  it("returns 0 for already-dirty coord", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    transitionToDirty(db, "S-x");
    expect(transitionToDirty(db, "S-x")).toBe(0);  // no-op on already dirty
  });
});

describe("persistNarration", () => {
  it("flips dirty → done with content + summary", () => {
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 0, end_ts: 86400 });
    transitionToDirty(db, "D-2026-05-15");
    persistNarration(db, { coord: "D-2026-05-15", content: "the day's story", summary: "short" });
    const row = getLegoByCoord(db, "D-2026-05-15");
    expect(row?.state).toBe("done");
    expect(row?.content).toBe("the day's story");
    expect(row?.summary).toBe("short");
  });

  it("resets retry_count on success", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    transitionToDirty(db, "S-x");
    incrementRetryCount(db, "S-x");
    incrementRetryCount(db, "S-x");
    expect(getLegoByCoord(db, "S-x")?.retry_count).toBe(2);
    persistNarration(db, { coord: "S-x", content: "c", summary: "s" });
    expect(getLegoByCoord(db, "S-x")?.retry_count).toBe(0);
  });

  it("optionally persists timeline, subjects, stats", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    transitionToDirty(db, "S-x");
    persistNarration(db, {
      coord: "S-x",
      content: "c",
      summary: "s",
      timeline: "rendered timeline",
      subjects: '[{"id":"ethan","kind":"person","role":"actor"}]',
      stats: '{"event_count":3}',
    });
    const row = getLegoByCoord(db, "S-x");
    expect(row?.timeline).toBe("rendered timeline");
    expect(row?.subjects).toContain("ethan");
    expect(row?.stats).toContain("event_count");
  });
});

describe("markFailed", () => {
  it("flips dirty → failed", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    transitionToDirty(db, "S-x");
    expect(markFailed(db, "S-x")).toBe(1);
    expect(getLegoByCoord(db, "S-x")?.state).toBe("failed");
  });

  it("returns 0 for non-dirty coord", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    expect(markFailed(db, "S-x")).toBe(0);  // still pending, not dirty
  });
});

describe("incrementRetryCount", () => {
  it("increments by 1", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    incrementRetryCount(db, "S-x");
    incrementRetryCount(db, "S-x");
    incrementRetryCount(db, "S-x");
    expect(getLegoByCoord(db, "S-x")?.retry_count).toBe(3);
  });
});

describe("getLegoByCoord / existsLego", () => {
  it("getLegoByCoord returns null for missing coord", () => {
    expect(getLegoByCoord(db, "X-nope")).toBeNull();
  });

  it("existsLego returns false for missing, true for present", () => {
    expect(existsLego(db, "S-x")).toBe(false);
    createPending(db, { coord: "S-x", grain: "session", start_ts: 0, end_ts: 0 });
    expect(existsLego(db, "S-x")).toBe(true);
  });
});

describe("getDirtyLegos / countDirty", () => {
  beforeEach(() => {
    // Three atoms: two dirty, one pending. Two ticks: one dirty, one done.
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 100 });
    createPending(db, { coord: "A-2", grain: "atom", start_ts: 200, end_ts: 200 });
    createPending(db, { coord: "A-3", grain: "atom", start_ts: 300, end_ts: 300 });
    createPending(db, { coord: "S-1", grain: "session", start_ts: 100, end_ts: 1000 });
    createPending(db, { coord: "S-2", grain: "session", start_ts: 1000, end_ts: 2000 });
    transitionToDirty(db, "A-1");
    transitionToDirty(db, "A-2");
    transitionToDirty(db, "S-1");
    transitionToDirty(db, "S-2");
    persistNarration(db, { coord: "S-2", content: "c", summary: "s" });  // back to done
  });

  it("getDirtyLegos returns dirty legos of the requested grain, oldest first", () => {
    const atoms = getDirtyLegos(db, "atom", 10);
    expect(atoms.map((a) => a.coord)).toEqual(["A-1", "A-2"]);
  });

  it("getDirtyLegos honors the budget", () => {
    const atoms = getDirtyLegos(db, "atom", 1);
    expect(atoms.length).toBe(1);
    expect(atoms[0]!.coord).toBe("A-1");
  });

  it("getDirtyLegos returns empty for grain with no dirty rows", () => {
    expect(getDirtyLegos(db, "session", 10).map((t) => t.coord)).toEqual(["S-1"]);
    expect(getDirtyLegos(db, "day", 10)).toEqual([]);
  });

  it("countDirty returns total across all grains by default", () => {
    expect(countDirty(db)).toBe(3);  // A-1, A-2, T-1 (T-2 went back to done)
  });

  it("countDirty filters by grain when specified", () => {
    expect(countDirty(db, "atom")).toBe(2);
    expect(countDirty(db, "session")).toBe(1);
    expect(countDirty(db, "day")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getDirtyDayWindows — catchup day-by-day (2026-06-03), Test T9.
//
// A day "has work" iff its day lego is dirty OR it has ≥1 non-failed atom in
// [start,end) that isn't done yet. ORDER BY start_ts ASC is a HARD contract
// (prior-context relies on atoms narrating oldest-first across day boundaries).
// ---------------------------------------------------------------------------
describe("getDirtyDayWindows", () => {
  // Three calendar days, inserted OUT of chronological order so a naive
  // rowid-order return would fail the ascending assertion.
  const D1_START = 1_000_000, D1_END = D1_START + 86400;  // earliest
  const D2_START = D1_END,    D2_END = D2_START + 86400;
  const D3_START = D2_END,    D3_END = D3_START + 86400;  // latest

  function dayDirty(coord: string, start: number, end: number) {
    createPending(db, { coord, grain: "day", start_ts: start, end_ts: end });
    transitionToDirty(db, coord);
  }
  function dayDone(coord: string, start: number, end: number) {
    createPending(db, { coord, grain: "day", start_ts: start, end_ts: end });
    persistNarration(db, { coord, content: "c", summary: "s" });
  }

  it("returns dirty-day-lego windows ascending by start_ts, regardless of insert order", () => {
    // Insert D3 (latest) first, then D1, then D2 — rowid order ≠ time order.
    dayDirty("D-3", D3_START, D3_END);
    dayDirty("D-1", D1_START, D1_END);
    dayDirty("D-2", D2_START, D2_END);
    const windows = getDirtyDayWindows(db);
    expect(windows.map((w) => w.coord)).toEqual(["D-1", "D-2", "D-3"]);
    expect(windows[0]!.start_ts).toBe(D1_START);
    expect(windows[0]!.end_ts).toBe(D1_END);
  });

  it("includes a day whose lego is NOT dirty but has unstarted (pending/dirty) atoms — ascending", () => {
    // D-1: done lego, but a PENDING atom inside its window → still has work.
    dayDone("D-1", D1_START, D1_END);
    createPending(db, { coord: "A-d1", grain: "atom", start_ts: D1_START + 100, end_ts: D1_START + 100 });
    // D-2: done lego, a DIRTY atom inside → still has work.
    dayDone("D-2", D2_START, D2_END);
    createPending(db, { coord: "A-d2", grain: "atom", start_ts: D2_START + 100, end_ts: D2_START + 100 });
    transitionToDirty(db, "A-d2");

    const windows = getDirtyDayWindows(db);
    // The EXISTS-atom branch yields these even though both day legos are 'done';
    // ORDER BY start_ts ASC must still hold (not the atom-subquery rowid order).
    expect(windows.map((w) => w.coord)).toEqual(["D-1", "D-2"]);
  });

  it("excludes a fully-done day (done lego + only done/failed atoms)", () => {
    dayDone("D-1", D1_START, D1_END);
    // done atom inside the window — not 'dirty'/'pending', so no work.
    createPending(db, { coord: "A-done", grain: "atom", start_ts: D1_START + 100, end_ts: D1_START + 100 });
    persistNarration(db, { coord: "A-done", content: "c", summary: "s" });
    // failed atom inside the window — excluded too (a real error, not 'work').
    createPending(db, { coord: "A-fail", grain: "atom", start_ts: D1_START + 200, end_ts: D1_START + 200 });
    transitionToDirty(db, "A-fail");
    markFailed(db, "A-fail");

    expect(getDirtyDayWindows(db)).toEqual([]);
  });

  it("a dirty day lego is returned even with zero atoms in its window", () => {
    dayDirty("D-1", D1_START, D1_END);
    expect(getDirtyDayWindows(db).map((w) => w.coord)).toEqual(["D-1"]);
  });
});
