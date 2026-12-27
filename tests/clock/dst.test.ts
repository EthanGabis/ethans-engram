// Local days and weeks around a clock change. A local day then has 23 or 25 hours, and in some
// zones midnight does not exist.

import { afterEach, describe, expect, it } from "bun:test";
import { tsAtLocalMidnight, dateStrOf, _resetTZForTest } from "../../src/clock";
import { dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoordToTsRange } from "../../src/grouper/week";
import { coordToTsRange } from "../../src/orchestrator/coord";
import { insertEvent, openDb } from "../../src/db";

const previousTz = process.env.ENGRAM_TZ;

function setTZ(tz: string | undefined) {
  if (tz === undefined) delete process.env.ENGRAM_TZ;
  else process.env.ENGRAM_TZ = tz;
  _resetTZForTest();
}

afterEach(() => setTZ(previousTz));

const ZONES = [
  "UTC", "America/New_York", "America/Santiago", "America/Havana", "Europe/London", "Asia/Jerusalem",
  "Asia/Beirut", "Asia/Kolkata", "Africa/Cairo", "Australia/Lord_Howe", "Pacific/Auckland",
];

describe("local midnight", () => {
  it.each(ZONES)("is the first second of every day of 2026 in %s", (tz) => {
    setTZ(tz);
    const wrong: string[] = [];
    for (let ms = Date.UTC(2026, 0, 1); ms < Date.UTC(2027, 0, 1); ms += 86_400_000) {
      const date = new Date(ms).toISOString().slice(0, 10);
      const start = tsAtLocalMidnight(date);
      if (dateStrOf(start) !== date || dateStrOf(start - 1) === date) wrong.push(date);
    }
    expect(wrong).toEqual([]);
  });
});

describe("day and week windows", () => {
  it.each([
    ["2026-11-01", 25, 7 * 24 + 1],
    ["2026-03-08", 23, 7 * 24 - 1],
    ["2026-06-07", 24, 7 * 24],
  ])("New York, Sunday %s: %d hours, and %d hours in its week", (date, dayHours, weekHours) => {
    setTZ("America/New_York");
    for (const range of [dayCoordToTsRange(`D-${date}`)!, coordToTsRange(`D-${date}`)!]) {
      expect((range.end - range.start) / 3600).toBe(dayHours);
    }
    for (const range of [weekCoordToTsRange(`W-${date}`)!, coordToTsRange(`W-${date}`)!]) {
      expect((range.end - range.start) / 3600).toBe(weekHours);
    }
  });

  it("an event in the last hour of a 25-hour day is inside the stored windows", () => {
    setTZ("America/New_York");
    const ts = Date.UTC(2026, 10, 2, 4, 30) / 1000; // 2026-11-01 23:30 local time
    const db = openDb(":memory:");
    insertEvent(db, { ts, source: "git", type: "commit_pushed", payload: { sha: "a", repo: "r" }, subjects: [] });
    const rows = db.query("SELECT coord, start_ts, end_ts FROM legos WHERE grain IN ('day', 'week') ORDER BY coord").all() as
      { coord: string; start_ts: number; end_ts: number }[];
    expect(rows.map((r) => r.coord)).toEqual(["D-2026-11-01", "W-2026-11-01"]);
    for (const row of rows) expect(ts >= row.start_ts && ts < row.end_ts).toBe(true);
  });
});
