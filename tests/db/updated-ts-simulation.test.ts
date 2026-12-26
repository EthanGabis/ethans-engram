// Verifies that lego writes stamp updated_ts via nowSeconds() so simulated
// time is honored during replay / backfill. Regression guard for the bug
// where Math.floor(Date.now() / 1000) leaked real wall time into rows
// persisted under setSimulatedTime().

import { describe, it, expect } from "bun:test";
import { openDb, upsertLego, ensureDayDirty } from "../../src/db";
import { setSimulatedTime, clearSimulatedTime } from "../../src/clock";
import type { Lego } from "../../src/types";

const PAST_TS = 1_700_000_000; // 2023-11-14, well before any real wall clock value in tests

describe("updated_ts honors simulated clock", () => {
  it("upsertLego stamps updated_ts from nowSeconds() under simulation", () => {
    const db = openDb(":memory:");
    setSimulatedTime(PAST_TS);
    try {
      const lego: Lego = {
        coord: "D-2023-11-14",
        grain: "day",
        start_ts: PAST_TS,
        end_ts: PAST_TS + 86400,
        state: "done",
        stats: {},
        subjects: [],
        timeline: "",
        content: "test content",
        summary: "test summary",
      };
      upsertLego(db, lego);
      const row = db
        .query(`SELECT updated_ts FROM legos WHERE coord = ?`)
        .get("D-2023-11-14") as { updated_ts: number };
      expect(row.updated_ts).toBe(PAST_TS);
    } finally {
      clearSimulatedTime();
    }
  });

  it("ensureDayDirty placeholder uses nowSeconds() under simulation", () => {
    const db = openDb(":memory:");
    setSimulatedTime(PAST_TS);
    try {
      ensureDayDirty(db, PAST_TS);
      const row = db
        .query(`SELECT updated_ts FROM legos WHERE grain = 'day'`)
        .get() as { updated_ts: number };
      expect(row.updated_ts).toBe(PAST_TS);
    } finally {
      clearSimulatedTime();
    }
  });
});
