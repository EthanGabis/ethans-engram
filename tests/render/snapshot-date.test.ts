import { afterEach, expect, it } from "bun:test";
import { _resetTZForTest } from "../../src/clock";
import { dateCoordOfTs } from "../../src/render/snapshot-view";

const realTz = process.env.ENGRAM_TZ;
afterEach(() => {
  if (realTz === undefined) delete process.env.ENGRAM_TZ;
  else process.env.ENGRAM_TZ = realTz;
  _resetTZForTest();
});

it("uses the user's time zone for the snapshot date", () => {
  const ts = Date.UTC(2026, 11, 26, 22, 30) / 1000;
  const dates = ["America/Los_Angeles", "UTC", "Asia/Jerusalem"].map((tz) => {
    process.env.ENGRAM_TZ = tz;
    _resetTZForTest();
    return dateCoordOfTs(ts);
  });
  expect(dates).toEqual(["26.12.2026", "26.12.2026", "27.12.2026"]);
});
