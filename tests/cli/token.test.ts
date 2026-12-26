import { describe, it, expect, afterEach } from "bun:test";
import { resolveToken, resolveGrainAlias, parseWindow } from "../../src/cli/token";
import { setSimulatedTime, clearSimulatedTime } from "../../src/clock";

describe("resolveToken - strict date validation", () => {
  it("rejects invalid day-of-month (D-2026-04-99)", () => {
    expect(resolveToken("D-2026-04-99")).toBeNull();
  });

  it("rejects invalid February date (D-2026-02-30)", () => {
    expect(resolveToken("D-2026-02-30")).toBeNull();
  });

  it("rejects invalid month (D-2026-13-01)", () => {
    expect(resolveToken("D-2026-13-01")).toBeNull();
  });

  it("rejects non-padded components (D-2026-4-5)", () => {
    expect(resolveToken("D-2026-4-5")).toBeNull();
  });
});

describe("resolveToken - valid coords", () => {
  it("accepts valid week coord", () => {
    expect(resolveToken("W-2026-04-19")).toEqual({
      coord: "W-2026-04-19",
      grain: "week",
    });
  });

  it("accepts valid day coord", () => {
    expect(resolveToken("D-2026-04-21")).toEqual({
      coord: "D-2026-04-21",
      grain: "day",
    });
  });

  it("accepts valid session coord", () => {
    expect(resolveToken("S-1776701514")).toEqual({
      coord: "S-1776701514",
      grain: "session",
    });
  });
});

describe("resolveToken - S/T coord edge cases", () => {
  it("rejects zero session id (S-0)", () => {
    expect(resolveToken("S-0")).toBeNull();
  });

  it("rejects non-numeric session id (S-abc)", () => {
    expect(resolveToken("S-abc")).toBeNull();
  });
});

describe("resolveToken - new orchestrator datetime coords", () => {
  // Post-Phase-8 cutover, S-/T- coords use local-time datetime bodies
  // instead of opaque unix timestamps. Both formats must resolve during the
  // transition period (legacy DBs vs freshly bootstrapped DBs).
  it("accepts new session datetime coord", () => {
    expect(resolveToken("S-2026-05-25T14:30")).toEqual({
      coord: "S-2026-05-25T14:30",
      grain: "session",
    });
  });

  it("accepts new session coord with disambiguator (~2)", () => {
    expect(resolveToken("S-2026-05-25T14:30~2")).toEqual({
      coord: "S-2026-05-25T14:30~2",
      grain: "session",
    });
  });

  it("rejects datetime with seconds (atom format, not session/tick)", () => {
    // Atoms are S-...T...:SS, but atoms aren't user-addressable via tokens.
    expect(resolveToken("S-2026-05-25T14:30:45")).toBeNull();
  });

  it("rejects truncated datetime (S-2026-05-25)", () => {
    // Without T-HH:MM body this would collide with day-coord semantics.
    expect(resolveToken("S-2026-05-25")).toBeNull();
  });

  it("rejects malformed disambiguator (~abc)", () => {
    expect(resolveToken("S-2026-05-25T14:30~abc")).toBeNull();
  });

  it("rejects unpadded month/day (S-2026-5-25T14:30)", () => {
    expect(resolveToken("S-2026-5-25T14:30")).toBeNull();
  });
});

describe("resolveToken - shortcuts", () => {
  it("'today' returns a day coord", () => {
    const r = resolveToken("today");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("day");
    expect(r!.coord.startsWith("D-")).toBe(true);
    expect(/^D-\d{4}-\d{2}-\d{2}$/.test(r!.coord)).toBe(true);
  });

  it("'yesterday' returns a day coord", () => {
    const r = resolveToken("yesterday");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("day");
    expect(/^D-\d{4}-\d{2}-\d{2}$/.test(r!.coord)).toBe(true);
  });

  it("'3d' returns a day coord", () => {
    const r = resolveToken("3d");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("day");
    expect(/^D-\d{4}-\d{2}-\d{2}$/.test(r!.coord)).toBe(true);
  });

  it("'2w' returns a week coord", () => {
    const r = resolveToken("2w");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("week");
    expect(/^W-\d{4}-\d{2}-\d{2}$/.test(r!.coord)).toBe(true);
  });

  it("'this-week' returns a week coord", () => {
    const r = resolveToken("this-week");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("week");
  });

  it("'last-week' returns a week coord", () => {
    const r = resolveToken("last-week");
    expect(r).not.toBeNull();
    expect(r!.grain).toBe("week");
  });

  it("bare YYYY-MM-DD returns a day coord", () => {
    expect(resolveToken("2026-04-21")).toEqual({
      coord: "D-2026-04-21",
      grain: "day",
    });
  });

  it("bare YYYY-MM-DD with invalid date returns null", () => {
    expect(resolveToken("2026-02-30")).toBeNull();
  });
});

describe("sundayNWeeksAgo DST boundary — Israel 2026-03-27 spring-forward", () => {
  // Covers the bug fixed by switching to sundayDateOf(): raw-seconds subtraction
  // across the DST transition landed in the wrong local day on one side.
  // Both timestamps are Friday 2026-03-27 (week starts Sunday 2026-03-22).
  const PRE_DST = Date.UTC(2026, 2, 26, 23, 30, 0) / 1000;   // 01:30 IST pre-transition
  const POST_DST = Date.UTC(2026, 2, 27, 0, 30, 0) / 1000;   // 03:30 IST post-transition

  afterEach(() => {
    clearSimulatedTime();
  });

  it("pre-DST 'this-week' resolves to W-2026-03-22", () => {
    setSimulatedTime(PRE_DST);
    expect(resolveToken("this-week")).toEqual({ coord: "W-2026-03-22", grain: "week" });
  });

  it("post-DST 'this-week' resolves to W-2026-03-22", () => {
    setSimulatedTime(POST_DST);
    expect(resolveToken("this-week")).toEqual({ coord: "W-2026-03-22", grain: "week" });
  });

  it("both sides of DST boundary yield the same week coord", () => {
    setSimulatedTime(PRE_DST);
    const pre = resolveToken("this-week");
    setSimulatedTime(POST_DST);
    const post = resolveToken("this-week");
    expect(pre).toEqual(post);
  });
});

describe("resolveGrainAlias", () => {
  it("'session' resolves to 'session'", () => {
    expect(resolveGrainAlias("session")).toBe("session");
  });

  it("'sessions' resolves to 'session'", () => {
    expect(resolveGrainAlias("sessions")).toBe("session");
  });

  it("'day' returns null (resolveToken handles it)", () => {
    expect(resolveGrainAlias("day")).toBeNull();
  });

  it("'week' returns null (resolveToken handles it)", () => {
    expect(resolveGrainAlias("week")).toBeNull();
  });

  it("'foo' returns null", () => {
    expect(resolveGrainAlias("foo")).toBeNull();
  });
});

describe("parseWindow - find time windows", () => {
  // durations are TZ-independent for these non-DST-transition dates (Jan/Feb 2025)
  it("a single day → a 24h window", () => {
    const w = parseWindow("1.2.2025");
    expect(w).not.toBeNull();
    expect(w!.end - w!.start).toBe(86400);
  });

  it("a week → a 7-day window", () => {
    const w = parseWindow("W.1.2.2025");
    expect(w).not.toBeNull();
    expect(w!.end - w!.start).toBe(7 * 86400);
  });

  it("a range a..b → from a's start to b's end (all of January = 31 days)", () => {
    const w = parseWindow("1.1.2025..31.1.2025");
    expect(w).not.toBeNull();
    expect(w!.start).toBeLessThan(w!.end);
    expect(w!.end - w!.start).toBe(31 * 86400);
  });

  it("range is order-insensitive (b..a == a..b)", () => {
    expect(parseWindow("31.1.2025..1.1.2025")).toEqual(parseWindow("1.1.2025..31.1.2025"));
  });

  it("a plain query word → null (stays part of the find query)", () => {
    expect(parseWindow("annual")).toBeNull();
  });

  it("a sub-position coord (1.2.2025.3) → null (a window is a whole day or week)", () => {
    expect(parseWindow("1.2.2025.3")).toBeNull();
  });

  it("a malformed range (1.2.2025..) → null", () => {
    expect(parseWindow("1.2.2025..")).toBeNull();
  });

  // month form M.YYYY — durations TZ-independent for Feb/Dec (no DST transition in either)
  it("a month M.YYYY → that whole month (Feb 2025 = 28 days)", () => {
    const w = parseWindow("2.2025");
    expect(w).not.toBeNull();
    expect(w!.end - w!.start).toBe(28 * 86400);
  });

  it("December M.YYYY rolls into the next year (Dec 2025 = 31 days)", () => {
    const w = parseWindow("12.2025");
    expect(w).not.toBeNull();
    expect(w!.end - w!.start).toBe(31 * 86400);
  });

  it("an invalid month (13.2025) → null", () => {
    expect(parseWindow("13.2025")).toBeNull();
  });
});
