import { describe, it, expect } from "bun:test";
import { validateLengthBounds, type LengthBounds } from "../../src/narrate/validate";
import type { ParsedNarration } from "../../src/narrate/validate";

const BOUNDS: LengthBounds = { summaryMax: 100, totalMax: 300 };

describe("validateLengthBounds", () => {
  it("under both bounds → ok", () => {
    const parsed: ParsedNarration = {
      summary: "A".repeat(50),           // 50 < 100
      sentences: ["B".repeat(100)],       // total = 50 + 100 = 150 < 300
    };
    const result = validateLengthBounds(parsed, BOUNDS);
    expect(result.ok).toBe(true);
  });

  it("exactly at summary max → ok (boundary is inclusive — > not >=)", () => {
    const parsed: ParsedNarration = {
      summary: "A".repeat(100),           // 100 == summaryMax → NOT over
      sentences: ["B".repeat(50)],        // total = 100 + 50 = 150 < 300
    };
    const result = validateLengthBounds(parsed, BOUNDS);
    expect(result.ok).toBe(true);
  });

  it("over summary max → failure with which=summary", () => {
    const parsed: ParsedNarration = {
      summary: "A".repeat(101),           // 101 > 100
      sentences: ["B".repeat(50)],
    };
    const result = validateLengthBounds(parsed, BOUNDS);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("length_bounds");
      expect(result.failure.which).toBe("summary");
      expect(result.failure.actual).toBe(101);
      expect(result.failure.max).toBe(100);
    }
  });

  it("summary OK but total over → failure with which=total", () => {
    const parsed: ParsedNarration = {
      summary: "A".repeat(50),            // 50 < 100 — summary OK
      sentences: ["B".repeat(260)],       // total = 50 + 260 = 310 > 300
    };
    const result = validateLengthBounds(parsed, BOUNDS);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("length_bounds");
      expect(result.failure.which).toBe("total");
      expect(result.failure.actual).toBe(310);
      expect(result.failure.max).toBe(300);
    }
  });
});
