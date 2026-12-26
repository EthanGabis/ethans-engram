import { describe, it, expect } from "bun:test";
import {
  parseStrictJson,
  validateHeadline,
  type ParsedNarration,
} from "../../src/narrate/validate";

// ===========================================================================
// Task 2.2 — the NEW headline output contract.
//
//   Atom / Cluster: {"summary":"<one line>","cite":"#N"}   (cite optional)
//   Day   / Week:   {"summary":"<short paragraph>"}        (no cite)
//
// `validateHeadline(parsed, itemCount)`:
//   - summary must be non-empty
//   - cite is OPTIONAL; when present, every #N token must be in 1..itemCount
//   - NO length cap, NO coverage requirement, NO anchor-substring check
//
// `parseStrictJson` / `validateSchema` must accept the new {summary, cite?}
// shape WITHOUT breaking the legacy {summary, sentences[]} consumers — it
// branches on the presence of `sentences`.
// ===========================================================================

describe("parseStrictJson — new headline shape", () => {
  it("accepts {summary, cite} (no sentences) and exposes .narration", () => {
    const raw = JSON.stringify({ summary: "Ethan fixed the daemon", cite: "#1, #2" });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.narration.summary).toBe("Ethan fixed the daemon");
      expect(result.narration.cite).toBe("#1, #2");
      // sentences must be a (possibly empty) array so legacy readers don't crash.
      expect(Array.isArray(result.narration.sentences)).toBe(true);
    }
  });

  it("accepts {summary} alone (day/week — no cite, no sentences)", () => {
    const raw = JSON.stringify({ summary: "A long day across several threads." });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.narration.summary).toBe("A long day across several threads.");
      expect(result.narration.cite).toBeUndefined();
      expect(Array.isArray(result.narration.sentences)).toBe(true);
    }
  });

  it("rejects {summary, cite} where cite is not a string", () => {
    const raw = JSON.stringify({ summary: "x", cite: 7 });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("schema");
    }
  });

  it("rejects an object missing summary (no sentences branch either)", () => {
    const raw = JSON.stringify({ cite: "#1" });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("schema");
    }
  });
});

describe("parseStrictJson — legacy {summary, sentences[]} shape still works", () => {
  it("accepts the legacy shape unchanged", () => {
    const raw = JSON.stringify({ summary: "#1 s", sentences: ["#1 hello", "#2 there"] });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.narration.summary).toBe("#1 s");
      expect(result.narration.sentences).toEqual(["#1 hello", "#2 there"]);
    }
  });

  it("legacy: non-array sentences still rejected", () => {
    const raw = JSON.stringify({ summary: "#1 s", sentences: "nope" });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("schema");
  });

  it("legacy: non-string sentence entry still rejected", () => {
    const raw = JSON.stringify({ summary: "#1 s", sentences: [{ text: "y" }] });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("schema");
  });
});

describe("validateHeadline", () => {
  // ---- happy paths -------------------------------------------------------

  it("accepts {summary, cite} with cite in range", () => {
    const parsed: ParsedNarration = {
      summary: "Ethan raised the daemon test; Claude answered with a fix",
      sentences: [],
      cite: "#1, #2",
    };
    const result = validateHeadline(parsed, 2);
    expect(result.ok).toBe(true);
  });

  it("accepts {summary} alone (no cite — day/week grain)", () => {
    const parsed: ParsedNarration = {
      summary: "A short paragraph naming the day's arcs.",
      sentences: [],
    };
    const result = validateHeadline(parsed, 5);
    expect(result.ok).toBe(true);
  });

  it("accepts a single-cite headline", () => {
    const parsed: ParsedNarration = {
      summary: "one thing happened",
      sentences: [],
      cite: "#1",
    };
    const result = validateHeadline(parsed, 1);
    expect(result.ok).toBe(true);
  });

  it("has NO length cap — a very long summary still passes", () => {
    const parsed: ParsedNarration = {
      summary: "x".repeat(5000),
      sentences: [],
      cite: "#1",
    };
    const result = validateHeadline(parsed, 1);
    expect(result.ok).toBe(true);
  });

  it("has NO coverage requirement — citing only one of many items passes", () => {
    const parsed: ParsedNarration = {
      summary: "names just the first thread",
      sentences: [],
      cite: "#1",
    };
    const result = validateHeadline(parsed, 9);
    expect(result.ok).toBe(true);
  });

  it("permissive cite block: '#2, (opus-4-7)' extracts cite=[2] and passes", () => {
    const parsed: ParsedNarration = {
      summary: "the model critiqued the plan",
      sentences: [],
      cite: "#2, (opus-4-7)",
    };
    const result = validateHeadline(parsed, 3);
    expect(result.ok).toBe(true);
  });

  // ---- rejections --------------------------------------------------------

  it("rejects an empty summary", () => {
    const parsed: ParsedNarration = { summary: "", sentences: [], cite: "#1" };
    const result = validateHeadline(parsed, 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("schema");
  });

  it("rejects a whitespace-only summary", () => {
    const parsed: ParsedNarration = { summary: "   \n\t ", sentences: [] };
    const result = validateHeadline(parsed, 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("schema");
  });

  it("rejects an out-of-range cite (#42 with itemCount=3)", () => {
    const parsed: ParsedNarration = {
      summary: "cites too far",
      sentences: [],
      cite: "#42",
    };
    const result = validateHeadline(parsed, 3);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_range");
      if (result.failure.kind === "inline_cite_range") {
        expect(result.failure.badCite).toBe(42);
        expect(result.failure.validRange).toEqual([1, 3]);
      }
    }
  });

  it("rejects a #0 cite (below range)", () => {
    const parsed: ParsedNarration = {
      summary: "cites zero",
      sentences: [],
      cite: "#0",
    };
    const result = validateHeadline(parsed, 3);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("inline_cite_range");
  });

  it("rejects a malformed cite that contains no #N token", () => {
    const parsed: ParsedNarration = {
      summary: "garbage cite",
      sentences: [],
      cite: "nope",
    };
    const result = validateHeadline(parsed, 3);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("inline_cite_format");
  });

  it("rejects when one of several cite tokens is out of range", () => {
    const parsed: ParsedNarration = {
      summary: "mixed cites",
      sentences: [],
      cite: "#1, #9",
    };
    const result = validateHeadline(parsed, 3);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_range");
      if (result.failure.kind === "inline_cite_range") {
        expect(result.failure.badCite).toBe(9);
      }
    }
  });
});
