import { describe, it, expect } from "bun:test";
import {
  parseStrictJson,
  validateInlineCites,
  type ParsedNarration,
} from "../../src/narrate/validate";

// ---------------------------------------------------------------------------
// parseStrictJson — JSON shape + schema for {summary: string, sentences: string[]}
// ---------------------------------------------------------------------------

describe("parseStrictJson", () => {
  it("valid object parses ok and exposes .narration", () => {
    const raw = JSON.stringify({
      summary: "#1 s",
      sentences: ["#1 hello"],
    });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.narration.summary).toBe("#1 s");
      expect(result.narration.sentences).toEqual(["#1 hello"]);
    }
  });

  it("non-JSON string returns json_parse failure", () => {
    const result = parseStrictJson("not json");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("json_parse");
    }
  });

  it("JSON wrapped in ```json fences strips fences and parses ok", () => {
    const inner = JSON.stringify({
      summary: "#1 s",
      sentences: ["#1 x"],
    });
    const raw = "```json\n" + inner + "\n```";
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
  });

  it("JSON with leading prose falls back to brace-match and parses ok", () => {
    const inner = JSON.stringify({
      summary: "#1 s",
      sentences: ["#1 x"],
    });
    const raw = "Here is the output:\n" + inner;
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
  });

  it("missing summary returns schema failure", () => {
    const raw = JSON.stringify({ sentences: ["#1 y"] });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("schema");
      if (result.failure.kind === "schema") {
        expect(result.failure.reason).toMatch(/summary/);
      }
    }
  });

  it("non-array sentences returns schema failure", () => {
    const raw = JSON.stringify({ summary: "#1 s", sentences: "nope" });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("schema");
    }
  });

  it("non-string sentence entry returns schema failure (object shape rejected)", () => {
    const raw = JSON.stringify({
      summary: "#1 s",
      sentences: [{ text: "y", cites: [1] }],
    });
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("schema");
    }
  });
});

// ---------------------------------------------------------------------------
// validateInlineCites — coverage + range + format + missing on string sentences
// (v1.2 bracket-free: every string starts with `#N` followed by whitespace)
// ---------------------------------------------------------------------------

describe("validateInlineCites", () => {
  // ---- happy paths -------------------------------------------------------

  it("3 sentences each citing #1/#2/#3 + summary #1, #2, #3 passes", () => {
    const parsed: ParsedNarration = {
      summary: "#1, #2, #3 summary",
      sentences: ["#1 one", "#2 two", "#3 three"],
    };
    const result = validateInlineCites(parsed, 3, "raw");
    expect(result.ok).toBe(true);
  });

  it("single sentence citing #1, #2 covers both items (compressed)", () => {
    const parsed: ParsedNarration = {
      summary: "#1, #2 combined",
      sentences: ["#1, #2 both items in one sentence"],
    };
    const result = validateInlineCites(parsed, 2, "raw");
    expect(result.ok).toBe(true);
  });

  // ---- inline_cite_missing -----------------------------------------------

  it("sentence with no leading # → inline_cite_missing on the sentence", () => {
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["no cite here at all"],
    };
    const result = validateInlineCites(parsed, 1, "raw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_missing");
      if (result.failure.kind === "inline_cite_missing") {
        expect(result.failure.inSummary).toBe(false);
        expect(result.failure.sentenceIndex).toBe(0);
      }
    }
  });

  it("summary with no leading # is accepted (summaries are plain prose)", () => {
    const parsed: ParsedNarration = {
      summary: "summary with no cite prefix",
      sentences: ["#1 x"],
    };
    expect(validateInlineCites(parsed, 1, "raw").ok).toBe(true);
  });

  // ---- inline_cite_format ------------------------------------------------

  it("malformed #a → inline_cite_format", () => {
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["#a bad cite"],
    };
    const result = validateInlineCites(parsed, 1, "raw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_format");
      if (result.failure.kind === "inline_cite_format") {
        expect(result.failure.inSummary).toBe(false);
      }
    }
  });

  it("malformed '# 1' (space after #) → inline_cite_format", () => {
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["# 1 bad cite"],
    };
    const result = validateInlineCites(parsed, 1, "raw");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("inline_cite_format");
  });

  // ---- v1.3 permissive cite block: decoration tokens allowed ------------

  it("permissive parser accepts '#2, (opus-4-7) prose' as cite=[2] + decoration", () => {
    // The motivating failure: a session narrator emitted "#2, (opus-4-7) opus-4-7
    // critiqued..." which the strict v1.2 regex rejected, burning 3 retries.
    // v1.3 extracts cite=[2], preserves "(opus-4-7)" as decoration.
    const parsed: ParsedNarration = {
      summary: "#1, #2 s",
      sentences: [
        "#1 first sentence",
        "#2, (opus-4-7) opus-4-7 critiqued the plan",
      ],
    };
    const result = validateInlineCites(parsed, 2, "raw");
    expect(result.ok).toBe(true);
  });

  it("permissive parser accepts '#1 [A-15808] (opus-4-7) prose' as cite=[1] + decorations", () => {
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["#1 [A-15808] (opus-4-7) said something"],
    };
    const result = validateInlineCites(parsed, 1, "raw");
    expect(result.ok).toBe(true);
  });

  it("permissive parser accepts '#1foo' as cite=[1] + prose 'foo' (v1.3)", () => {
    // v1.3 made the cite-block parser permissive: it extracts #N tokens
    // and stops at the first non-cite-eligible character. "#1foo" parses
    // as cite=[1] followed by prose "foo" (no explicit space required).
    // This intentionally accepts the model's "almost-right" output rather
    // than burning 3 retries on a single-character typo.
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["#1foo bad — no space"],
    };
    const result = validateInlineCites(parsed, 1, "raw");
    expect(result.ok).toBe(true);
  });

  // ---- inline_cite_range -------------------------------------------------

  it("#42 with itemCount=3 → inline_cite_range, badCite=42, validRange=[1,3]", () => {
    const parsed: ParsedNarration = {
      summary: "#1 s",
      sentences: ["#42 out of range", "#2 ok", "#3 ok"],
    };
    const result = validateInlineCites(parsed, 3, "raw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_range");
      if (result.failure.kind === "inline_cite_range") {
        expect(result.failure.badCite).toBe(42);
        expect(result.failure.validRange).toEqual([1, 3]);
        expect(result.failure.inSummary).toBe(false);
      }
    }
  });

  it("an out-of-range #42 in the summary is not treated as a cite", () => {
    const parsed: ParsedNarration = {
      summary: "#42 bad summary",
      sentences: ["#1 a", "#2 b", "#3 c"],
    };
    expect(validateInlineCites(parsed, 3, "raw").ok).toBe(true);
  });

  // ---- inline_cite_coverage — the KEY compression-failure test -----------

  it("summary covers all 3 items but only one sentence cites #1 → inline_cite_coverage with missingItems=[2,3]", () => {
    // This is the canonical "model wrote a covering summary but compressed
    // sentences too far" case. Summary range passes, sentence #1 passes range,
    // but coverage fails because items #2 and #3 never appear in any sentence
    // cite. The summary does NOT contribute to coverage — only sentences do.
    const parsed: ParsedNarration = {
      summary: "#1, #2, #3 covers everything in summary only",
      sentences: ["#1 only item one is cited"],
    };
    const result = validateInlineCites(parsed, 3, "raw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("inline_cite_coverage");
      if (result.failure.kind === "inline_cite_coverage") {
        expect(result.failure.missingItems).toEqual([2, 3]);
      }
    }
  });
});
