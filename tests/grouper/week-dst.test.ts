import { describe, it, expect } from "bun:test";
import { weekCoord } from "../../src/grouper/week";

describe("weekCoord DST boundary — Israel 2026-03-27 spring-forward", () => {
  // Israel DST transition: 2026-03-27 02:00 local → 03:00 local (UTC+2 → UTC+3).
  // Both sides are Friday 2026-03-27 — same week, Sunday start = 2026-03-22.

  const PRE_DST = Date.UTC(2026, 2, 26, 23, 30, 0) / 1000;   // 2026-03-27 01:30 IST (pre, UTC+2)
  const POST_DST = Date.UTC(2026, 2, 27, 0, 30, 0) / 1000;   // 2026-03-27 03:30 IST (post, UTC+3)

  it("pre-DST timestamp maps to correct Sunday coord", () => {
    expect(weekCoord(PRE_DST)).toBe("W-2026-03-22");
  });

  it("post-DST timestamp maps to correct Sunday coord", () => {
    expect(weekCoord(POST_DST)).toBe("W-2026-03-22");
  });

  it("both sides of DST boundary yield the same coord (same week)", () => {
    expect(weekCoord(PRE_DST)).toBe(weekCoord(POST_DST));
  });

  it("Sat 00:30 post-DST maps to correct Sunday (regression against raw-subtract bug)", () => {
    // 2026-03-28 00:30 IST (UTC+3, post-DST) — Saturday
    // Old code: ts - 6*86400 raw seconds lands at 2026-03-21 23:30 IST (PRE-DST UTC+2)
    // → fmtLocal gives "2026-03-21", wrong by a full week (would return W-2026-03-15).
    // New code: calendar-day arithmetic gives 2026-03-22 Sunday correctly.
    const SAT = Date.UTC(2026, 2, 27, 21, 30, 0) / 1000;
    expect(weekCoord(SAT)).toBe("W-2026-03-22");
  });
});
