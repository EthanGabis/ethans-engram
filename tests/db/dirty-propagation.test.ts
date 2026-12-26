// Regression tests for propagateDirtyFromNarration after Phase 11 (tick grain
// dropped). The atom → session cascade (via DB lookup) and session → day /
// day → week / week → no-op cascades are exercised here.

import { describe, it, expect } from "bun:test";
import { openDb, upsertLego } from "../../src/db/index";
import { propagateDirtyFromNarration } from "../../src/db/dirty-propagation";
import { dayCoord } from "../../src/grouper/day";
import { weekCoord } from "../../src/grouper/week";
import type { Lego } from "../../src/types";

const BASE_TS = 1_745_000_000; // ~2025-04-18, mid-week, away from DST

function getState(db: ReturnType<typeof openDb>, coord: string): string | undefined {
  const row = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as
    | { state: string }
    | undefined;
  return row?.state;
}

function makeSessionLego(start_ts: number, end_ts: number, state: Lego["state"]): Lego {
  return {
    coord: `S-${start_ts}`,
    grain: "session",
    start_ts,
    end_ts,
    state,
    stats: { event_count: 1 } as any,
    subjects: [],
    timeline: "prior timeline",
    content: "prior content",
    summary: "prior summary",
  } as Lego;
}

function makeDayLego(start_ts: number, end_ts: number, state: Lego["state"]): Lego {
  return {
    coord: dayCoord(start_ts),
    grain: "day",
    start_ts,
    end_ts,
    state,
    stats: {} as any,
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
  } as Lego;
}

function makeWeekLego(start_ts: number, end_ts: number, state: Lego["state"]): Lego {
  return {
    coord: weekCoord(start_ts),
    grain: "week",
    start_ts,
    end_ts,
    state,
    stats: {} as any,
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
  } as Lego;
}

describe("propagateDirtyFromNarration: existing cascade rules (no regression)", () => {
  it("session re-narration marks parent day dirty", () => {
    const db = openDb(":memory:");
    const sStart = BASE_TS;
    const dCoord = dayCoord(sStart);
    upsertLego(db, makeDayLego(sStart, sStart + 86400, "done"));

    propagateDirtyFromNarration(db, { grain: "session", start_ts: sStart }, true);

    expect(getState(db, dCoord)).toBe("dirty");
  });

  it("day re-narration marks parent week dirty", () => {
    const db = openDb(":memory:");
    const wCoord = weekCoord(BASE_TS);
    upsertLego(db, makeWeekLego(BASE_TS - 3 * 86400, BASE_TS + 4 * 86400, "done"));

    propagateDirtyFromNarration(db, { grain: "day", start_ts: BASE_TS }, true);

    expect(getState(db, wCoord)).toBe("dirty");
  });

  it("week re-narration is a no-op (no parent)", () => {
    const db = openDb(":memory:");
    // Must not throw and must not touch any rows.
    expect(() =>
      propagateDirtyFromNarration(db, { grain: "week", start_ts: BASE_TS }, true),
    ).not.toThrow();
  });

  it("session contentChanged=false is a no-op", () => {
    const db = openDb(":memory:");
    const sStart = BASE_TS;
    upsertLego(db, makeDayLego(sStart, sStart + 86400, "done"));

    propagateDirtyFromNarration(db, { grain: "session", start_ts: sStart }, false);

    expect(getState(db, dayCoord(sStart))).toBe("done");
  });
});

describe("propagateDirtyFromNarration: atom → containing session via DB lookup", () => {
  it("atom re-narration marks parent session dirty", () => {
    const db = openDb(":memory:");
    const sessStart = BASE_TS;
    const sessEnd = BASE_TS + 7200;
    upsertLego(db, makeSessionLego(sessStart, sessEnd, "done"));

    // Atom at sessStart + 60 falls inside the session window.
    propagateDirtyFromNarration(db, { grain: "atom", start_ts: sessStart + 60 }, true);

    expect(getState(db, `S-${sessStart}`)).toBe("dirty");
  });

  it("loose atom (no covering session) falls back to parent day", () => {
    const db = openDb(":memory:");
    const atomStart = BASE_TS + 30;
    const dCoord = dayCoord(atomStart);
    upsertLego(db, makeDayLego(BASE_TS, BASE_TS + 86400, "done"));

    propagateDirtyFromNarration(db, { grain: "atom", start_ts: atomStart }, true);

    expect(getState(db, dCoord)).toBe("dirty");
  });
});
