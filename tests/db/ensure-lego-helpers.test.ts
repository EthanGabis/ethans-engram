import { describe, it, expect } from "bun:test";
import { openDb, ensureWeekLego } from "../../src/db/index";
import { weekCoord } from "../../src/grouper/week";

// Fixed anchor: a Tuesday in the middle of a week, far from DST boundaries.
const BASE_TS = 1745000000; // ~ 2025-04-18 somewhere in the middle of a day

// =====================
// ensureWeekLego — sole surviving ensure helper after Phase 11.
// (ensureTickLego + ensureSessionLego were deleted; their roles are now
// covered by the orchestrator's onEventInserted, which creates pending
// placeholders for atom/session/day/week in a single transaction.)
// =====================

describe("ensureWeekLego", () => {
  it("creates an empty week placeholder on first event", () => {
    const db = openDb(":memory:");
    ensureWeekLego(db, BASE_TS);
    const row = db.query(`SELECT * FROM legos WHERE grain = 'week'`).get() as any;
    expect(row).toBeTruthy();
    expect(row.state).toBe("empty");
    expect(row.grain).toBe("week");
  });

  it("is idempotent on second call with same ts", () => {
    const db = openDb(":memory:");
    ensureWeekLego(db, BASE_TS);
    ensureWeekLego(db, BASE_TS);
    const count = (db.query(`SELECT COUNT(*) AS n FROM legos WHERE grain = 'week'`).get() as any).n;
    expect(count).toBe(1);
  });

  it("does NOT flip 'done' week to dirty (only propagateDirtyFromNarration does that)", () => {
    const db = openDb(":memory:");
    const coord = weekCoord(BASE_TS);
    db.query(
      `INSERT INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
       VALUES (?, 'week', ?, ?, 'done', '{}', '[]', 'x', 'y', 'z', 0)`,
    ).run(coord, BASE_TS - 86400, BASE_TS + 6 * 86400);
    ensureWeekLego(db, BASE_TS);
    const row = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as any;
    expect(row.state).toBe("done"); // not changed
  });
});
