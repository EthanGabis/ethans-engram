// Catchup incremental WEEK narration (2026-06-06).
//
// The catchup day-partitioned drain narrates each WEEK the moment ALL its days
// are terminal (done/failed, i.e. after retries) — not all weeks at the end of
// the run — so a long --full catchup is watchable week-by-week. These tests
// drive drainDirty() directly with a recording fake narrator (no Ollama) and
// assert the ordering + the readiness gate.
//
// Key subtlety guarded by test 3: propagateUpward → markContainerDirty flips an
// OPEN (pending) week to 'dirty' when one of its days completes, so the week's
// 'dirty' flag does NOT mean ready. The real gate is weekDaysAllTerminal: a week
// with any still-pending/dirty day in its span is withheld. LIVE
// (dayPartitioned:false) is covered by drain.test.ts (GRAIN_ORDER) and unchanged.

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { drainDirty, type NarrateFn } from "../../src/orchestrator/drain";
import { createPending, getLegoByCoord } from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

const ts = (month: number, d: number) => Math.floor(Date.UTC(2026, month, d, 0, 0, 0) / 1000);

function insertDirty(db: Database, f: { coord: string; grain: "day" | "week"; start_ts: number; end_ts: number }): void {
  createPending(db, f);
  db.prepare(`UPDATE legos SET state='dirty' WHERE coord = ?`).run(f.coord);
}

// Week of Sun 2026-05-17 → Sun 2026-05-24; next week → 2026-05-31.
const W1 = { coord: "W-2026-05-17", grain: "week" as const, start_ts: ts(4, 17), end_ts: ts(4, 24) };
const W2 = { coord: "W-2026-05-24", grain: "week" as const, start_ts: ts(4, 24), end_ts: ts(4, 31) };
const day = (d: number) => ({ coord: `D-2026-05-${d}`, grain: "day" as const, start_ts: ts(4, d), end_ts: ts(4, d + 1) });

describe("catchup — incremental week narration (dayPartitioned)", () => {
  it("narrates a week right after its last day, BEFORE the next week's days", async () => {
    const order: string[] = [];
    const rec: NarrateFn = async ({ lego }) => {
      order.push(`${lego.grain}:${lego.coord}`);
      return { ok: true, content: "c", summary: "s", elapsedMs: 1 };
    };
    insertDirty(db, W1);
    insertDirty(db, day(18));
    insertDirty(db, day(19));
    insertDirty(db, W2);
    insertDirty(db, day(25));
    insertDirty(db, day(26));

    await drainDirty(db, rec, { dayPartitioned: true });

    const i = (c: string) => order.indexOf(c);
    expect(i("week:W-2026-05-17")).toBeGreaterThan(i("day:D-2026-05-19")); // after its last day
    expect(i("week:W-2026-05-17")).toBeLessThan(i("day:D-2026-05-25"));    // before next week's days
    expect(i("week:W-2026-05-24")).toBeGreaterThan(i("day:D-2026-05-26")); // after its last day
    expect(order.filter((c) => c === "week:W-2026-05-17").length).toBe(1); // each week exactly once
    expect(order.filter((c) => c === "week:W-2026-05-24").length).toBe(1);
    for (const c of ["W-2026-05-17", "W-2026-05-24", "D-2026-05-18", "D-2026-05-26"])
      expect(getLegoByCoord(db, c)?.state).toBe("done");
  });

  it("a retrying day defers its week until the day finishes — week fires once, after the retry", async () => {
    const order: string[] = [];
    const tries: Record<string, number> = {};
    const flaky: NarrateFn = async ({ lego }) => {
      tries[lego.coord] = (tries[lego.coord] ?? 0) + 1;
      if (lego.coord === "D-2026-05-19" && tries[lego.coord] === 1) {
        return { ok: false, content: "", summary: "", raw: "transient", elapsedMs: 1 }; // fail once
      }
      order.push(`${lego.grain}:${lego.coord}`);
      return { ok: true, content: "c", summary: "s", elapsedMs: 1 };
    };
    insertDirty(db, W1);
    insertDirty(db, day(18));
    insertDirty(db, day(19));

    await drainDirty(db, flaky, { dayPartitioned: true });

    const wkIdx = order.indexOf("week:W-2026-05-17");
    const d19Idx = order.indexOf("day:D-2026-05-19");
    expect(d19Idx).toBeGreaterThanOrEqual(0);        // D-19 eventually succeeded
    expect(wkIdx).toBeGreaterThan(d19Idx);           // week only AFTER D-19 succeeded
    expect(order.filter((c) => c === "week:W-2026-05-17").length).toBe(1); // once, never premature
    expect(getLegoByCoord(db, "W-2026-05-17")?.state).toBe("done");
    expect(tries["D-2026-05-19"]).toBe(2);           // failed once, then succeeded
  });

  it("does NOT narrate a week while one of its days is still OPEN (pending) — the mid-week guard", async () => {
    const order: string[] = [];
    const rec: NarrateFn = async ({ lego }) => {
      order.push(`${lego.grain}:${lego.coord}`);
      return { ok: true, content: "c", summary: "s", elapsedMs: 1 };
    };
    insertDirty(db, W1);
    insertDirty(db, day(18));   // Monday — closed, dirty
    createPending(db, day(20)); // Wednesday — still OPEN (pending), no atoms

    await drainDirty(db, rec, { dayPartitioned: true });

    expect(order).toContain("day:D-2026-05-18");        // the closed day narrated
    expect(order).not.toContain("week:W-2026-05-17");   // week withheld — an open day remains
    expect(getLegoByCoord(db, "W-2026-05-17")?.state).not.toBe("done"); // not narrated
    expect(getLegoByCoord(db, "D-2026-05-20")?.state).toBe("pending");  // open day untouched
  });
});
