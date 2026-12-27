// Legos without text do not reach a parent:
//   1. The drainer deletes a lego whose narrator returns `abandoned: true`.
//   2. `buildTimelineForGrain` leaves out children that are not done.
//   3. It also leaves out done children with empty content.

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { drainDirty, type NarrateFn } from "../../src/orchestrator/drain";
import {
  createPending,
  persistNarration,
  getLegoByCoord,
  existsLego,
} from "../../src/orchestrator/lego";
import { buildTimelineForGrain } from "../../src/replay/service";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

// Helper: insert a lego directly in 'dirty' state (skipping pending).
function insertDirty(db: Database, fields: Parameters<typeof createPending>[1]): void {
  createPending(db, fields);
  db.prepare(`UPDATE legos SET state='dirty' WHERE coord = ?`).run(fields.coord);
}

// Helper: insert a lego in 'done' state with provided content/summary.
function insertDone(
  db: Database,
  fields: Parameters<typeof createPending>[1],
  content: string,
  summary: string,
): void {
  createPending(db, fields);
  persistNarration(db, { coord: fields.coord, content, summary });
}

describe("drainDirty handles abandoned outcome — lego is DELETED, not done-empty", () => {
  it("deletes a lego that the narrator abandons, and leaves its parent as it is", async () => {
    const dayStart = Date.UTC(2026, 4, 15) / 1000;
    const weekStart = Date.UTC(2026, 4, 10) / 1000;
    insertDone(db, { coord: "W-2026-05-10", grain: "week", start_ts: weekStart, end_ts: weekStart + 7 * 86400 }, "week text", "week summary");
    insertDirty(db, { coord: "D-2026-05-15", grain: "day", start_ts: dayStart, end_ts: dayStart + 86400 });

    const result = await drainDirty(db, async () => ({ ok: false, content: "", summary: "", abandoned: true, elapsedMs: 1 }));

    expect(result.abandoned.map((a) => a.coord)).toEqual(["D-2026-05-15"]);
    expect(existsLego(db, "D-2026-05-15")).toBe(false);
    expect(getLegoByCoord(db, "W-2026-05-10")?.state).toBe("done");
  });

  it("response.ok=true with empty content still goes through success path (no delete)", async () => {
    // Defensive: only `abandoned: true` triggers deletion. A narrator
    // returning ok=true with empty content is treated as a degenerate
    // success (writes empty done lego). The SQL filter in
    // buildTimelineForGrain protects rollups even if this happens.
    insertDirty(db, { coord: "D-2026-05-15", grain: "day", start_ts: 64800, end_ts: 151200 });

    const emptyOkNarrate: NarrateFn = async () => ({
      ok: true,
      content: "",
      summary: "",
      elapsedMs: 1,
    });

    await drainDirty(db, emptyOkNarrate);

    // Lego is NOT deleted — only `abandoned: true` triggers deletion.
    // (This documents the contract: callers must explicitly opt in.)
    expect(existsLego(db, "D-2026-05-15")).toBe(true);
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("done");
  });
});

describe("buildTimelineForGrain — skips non-done children (no-empty-legos SQL filter)", () => {
  it("day rollup excludes dirty, pending, and failed session children", () => {
    // Day window. Three session children with different states.
    const dayStart = Math.floor(Date.UTC(2026, 4, 15) / 1000);
    const dayEnd = dayStart + 86400;

    // Done with content — included
    insertDone(
      db,
      { coord: "S-done", grain: "session", start_ts: dayStart + 100, end_ts: dayStart + 200 },
      "done session content",
      "done",
    );
    // Dirty — excluded
    insertDirty(db, { coord: "S-dirty", grain: "session", start_ts: dayStart + 300, end_ts: dayStart + 400 });
    db.prepare(`UPDATE legos SET content='dirty session content' WHERE coord='S-dirty'`).run();
    // Pending — excluded
    createPending(db, { coord: "S-pending", grain: "session", start_ts: dayStart + 500, end_ts: dayStart + 600 });
    // Failed — excluded
    insertDirty(db, { coord: "S-failed", grain: "session", start_ts: dayStart + 700, end_ts: dayStart + 800 });
    db.prepare(`UPDATE legos SET state='failed', content='partial failed content' WHERE coord='S-failed'`).run();

    const timeline = buildTimelineForGrain(
      db,
      { coord: "D-2026-05-15", grain: "day", start_ts: dayStart, end_ts: dayEnd },
      {},
    );

    // Only the done session with content appears.
    expect(timeline).toContain("done session content");
    expect(timeline).not.toContain("dirty session content");
    expect(timeline).not.toContain("partial failed content");
    // No `(unnarrated · ...)` stubs whatsoever — those are gone.
    expect(timeline).not.toContain("(unnarrated");
    // Coords of excluded children should not appear either.
    expect(timeline).not.toContain("S-dirty");
    expect(timeline).not.toContain("S-pending");
    expect(timeline).not.toContain("S-failed");
  });

  it("week rollup excludes non-done day children", () => {
    const weekStart = Math.floor(Date.UTC(2026, 4, 11) / 1000);  // Monday
    const weekEnd = weekStart + 7 * 86400;

    insertDone(
      db,
      { coord: "D-2026-05-11", grain: "day", start_ts: weekStart, end_ts: weekStart + 86400 },
      "monday content",
      "monday",
    );
    insertDirty(db, {
      coord: "D-2026-05-12",
      grain: "day",
      start_ts: weekStart + 86400,
      end_ts: weekStart + 2 * 86400,
    });

    const timeline = buildTimelineForGrain(
      db,
      { coord: "W-2026-05-11", grain: "week", start_ts: weekStart, end_ts: weekEnd },
      {},
    );

    expect(timeline).toContain("monday content");
    expect(timeline).not.toContain("(unnarrated");
    expect(timeline).not.toContain("D-2026-05-12");
  });
});

describe("buildTimelineForGrain — skips done-empty children (defensive filter)", () => {
  it("day rollup excludes a session with state='done' but content=''", () => {
    const dayStart = Math.floor(Date.UTC(2026, 4, 15) / 1000);
    const dayEnd = dayStart + 86400;

    // Done with content — included
    insertDone(
      db,
      { coord: "S-good", grain: "session", start_ts: dayStart + 100, end_ts: dayStart + 200 },
      "good session content",
      "good",
    );
    // Done but content is empty — should be EXCLUDED by the SQL filter
    insertDone(
      db,
      { coord: "S-empty", grain: "session", start_ts: dayStart + 300, end_ts: dayStart + 400 },
      "",
      "",
    );

    const timeline = buildTimelineForGrain(
      db,
      { coord: "D-2026-05-15", grain: "day", start_ts: dayStart, end_ts: dayEnd },
      {},
    );

    expect(timeline).toContain("good session content");
    expect(timeline).not.toContain("S-empty");
    expect(timeline).not.toContain("(unnarrated");
  });
});
