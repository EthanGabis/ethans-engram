import { test, expect } from "bun:test";
import { parseTreeCoord, dayLegoCoord, legoCoordToDate } from "../../src/render/tree-coord";

test("parses a day", () => {
  expect(parseTreeCoord("29.5.2026")).toEqual({ kind: "day", y: 2026, m: 5, d: 29, path: [] });
});

test("parses an item path", () => {
  expect(parseTreeCoord("29.5.2026.2.3")).toEqual({ kind: "item", y: 2026, m: 5, d: 29, path: [2, 3] });
});

test("parses a week badge on any date", () => {
  expect(parseTreeCoord("W.29.5.2026")).toEqual({ kind: "week", y: 2026, m: 5, d: 29, path: [] });
});

test("rejects a week with an in-path", () => {
  expect(parseTreeCoord("W.29.5.2026.2")).toBeNull();
});

test("rejects aliases and garbage", () => {
  expect(parseTreeCoord("yesterday")).toBeNull();
  expect(parseTreeCoord("D-2026-05-29")).toBeNull();
  expect(parseTreeCoord("29.5")).toBeNull();
});

test("rejects out-of-range month/day and zero path index", () => {
  expect(parseTreeCoord("29.13.2026")).toBeNull();
  expect(parseTreeCoord("32.5.2026")).toBeNull();
  expect(parseTreeCoord("29.5.2026.0")).toBeNull();
});

test("dayLegoCoord zero-pads", () => {
  expect(dayLegoCoord({ y: 2026, m: 5, d: 9 })).toBe("D-2026-05-09");
});

test("legoCoordToDate round-trips both grains", () => {
  expect(legoCoordToDate("D-2026-05-29")).toBe("29.5.2026");
  expect(legoCoordToDate("W-2026-05-24")).toBe("W.24.5.2026");
  expect(legoCoordToDate("A-2026-05-29T23:26:30")).toBeNull();
});
