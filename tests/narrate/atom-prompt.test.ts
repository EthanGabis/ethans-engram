import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { ATOM_SYSTEM_PROMPT, buildAtomUserPrompt, buildRetryFeedback } from "../../src/narrate/atom-prompt";
import type { UserIdentity } from "../../src/types";

const MOCK_USER: UserIdentity = {
  primary: { email: "alice@example.com", name: "Alice" },
  aliases: [],
};

// ---------------------------------------------------------------------------
// ATOM_SYSTEM_PROMPT
// ---------------------------------------------------------------------------

describe("ATOM_SYSTEM_PROMPT", () => {
  test("starts with the canonical BASE_PROMPT", async () => {
    const { BASE_PROMPT } = await import("../../src/narrate/base-prompt");
    expect(ATOM_SYSTEM_PROMPT.startsWith(BASE_PROMPT)).toBe(true);
  });

  test("contains the grain-note delimiter exactly once", async () => {
    const { GRAIN_NOTE_DELIMITER } = await import("../../src/narrate/base-prompt");
    const matches = ATOM_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER);
    expect(matches.length).toBe(2);
  });

  test("ends with grain-specific ATOM framing — recording layer + headline contract", async () => {
    const { GRAIN_NOTE_DELIMITER } = await import("../../src/narrate/base-prompt");
    const noteSection = ATOM_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER)[1]!;
    expect(noteSection).toContain("ATOM grain");
    expect(noteSection).toContain("ALREADY preserved, word-for-word");
    // The atom emits one line in its own words; the turns stay verbatim beneath it.
    expect(noteSection).toContain("ONE direct line");
    expect(noteSection).not.toContain("every item MUST appear in at least one");
  });

  test("inherits AUDIENCE framing from base", () => {
    expect(ATOM_SYSTEM_PROMPT).toContain("RE-EXPERIENCE");
  });
});

// ---------------------------------------------------------------------------
// buildAtomUserPrompt
// ---------------------------------------------------------------------------

describe("buildAtomUserPrompt", () => {
  test("with user + items — starts with USER block in production renderUserMarkdown format (bolded name)", () => {
    const result = buildAtomUserPrompt({ user: MOCK_USER, items: "#1 X" });
    expect(result.startsWith("USER:\n# Journal-keeper: **Alice**")).toBe(true);
  });

  test("with user + items + context — contains all three sections in order USER → CONTEXT → ITEMS", () => {
    const result = buildAtomUserPrompt({
      user: MOCK_USER,
      items: "#1 something happened",
      context: "Prior narration text.",
    });
    const userIdx = result.indexOf("USER:");
    const contextIdx = result.indexOf("CONTEXT:");
    const itemsIdx = result.indexOf("ITEMS:");
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(contextIdx).toBeGreaterThan(userIdx);
    expect(itemsIdx).toBeGreaterThan(contextIdx);
    expect(result).toContain("Prior narration text.");
    expect(result).toContain("#1 something happened");
  });

  test("with no context — CONTEXT block is omitted", () => {
    const result = buildAtomUserPrompt({ user: MOCK_USER, items: "#1 X" });
    expect(result).not.toContain("CONTEXT:");
  });

  test("with user undefined — falls back to 'the user'", () => {
    const result = buildAtomUserPrompt({ user: undefined, items: "#1 Y" });
    expect(result).toContain("The journal-keeper is the user.");
  });
});

// ---------------------------------------------------------------------------
// buildRetryFeedback
// ---------------------------------------------------------------------------

describe("buildRetryFeedback", () => {
  // ---- json_parse / schema (unchanged baseline) -------------------------

  test("json_parse — mentions 'valid JSON' and 'no markdown'", () => {
    const result = buildRetryFeedback({ kind: "json_parse", raw: "", error: "" });
    expect(result).toContain("valid JSON");
    expect(result).toContain("no markdown");
  });

  test("schema — includes the failure reason", () => {
    const result = buildRetryFeedback({ kind: "schema", reason: "missing summary", raw: "" });
    expect(result).toContain("missing summary");
  });

  // ---- inline_cite_missing — sentence vs summary variants ---------------

  test("inline_cite_missing on sentence — mentions 'Sentence N' (1-indexed) and 'start with'", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_missing",
      sentenceIndex: 2,
      inSummary: false,
      raw: "",
    });
    expect(result).toContain("Sentence 3");
    expect(result).not.toContain("summary");
    expect(result).toMatch(/start/i);
  });

  test("inline_cite_missing on summary — mentions 'summary' and cite hint", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_missing",
      sentenceIndex: -1,
      inSummary: true,
      raw: "",
    });
    // The validator no longer raises this for summaries; the message is a guard.
    expect(result).toContain("Summary cite issue");
  });

  // ---- inline_cite_range — sentence vs summary variants -----------------

  test("inline_cite_range on sentence — mentions 'Sentence N', bad cite, valid range", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_range",
      sentenceIndex: 0,
      inSummary: false,
      badCite: 7,
      validRange: [1, 3],
      raw: "",
    });
    expect(result).toContain("Sentence 1");
    expect(result).toContain("#7");
    expect(result).toContain("#1-#3");
  });

  test("inline_cite_range on summary — mentions 'summary', bad cite, valid range", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_range",
      sentenceIndex: -1,
      inSummary: true,
      badCite: 9,
      validRange: [1, 4],
      raw: "",
    });
    expect(result).toContain("Summary cite range issue");
  });

  // ---- inline_cite_format — both variants -------------------------------

  test("inline_cite_format on sentence — references 'Sentence N' and cite format hint", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_format",
      sentenceIndex: 1,
      inSummary: false,
      raw: "",
    });
    expect(result).toContain("Sentence 2");
    expect(result).toMatch(/#1/);
  });

  test("inline_cite_format on summary — references 'summary' and cite format hint", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_format",
      sentenceIndex: -1,
      inSummary: true,
      raw: "",
    });
    expect(result).toContain("summary");
    expect(result).toMatch(/#1/);
  });

  // ---- inline_cite_coverage — lists the missing item numbers ------------

  test("inline_cite_coverage — lists every missing item number with `#` prefix", () => {
    const result = buildRetryFeedback({
      kind: "inline_cite_coverage",
      missingItems: [2, 3],
      raw: "",
    });
    expect(result).toContain("#2");
    expect(result).toContain("#3");
    expect(result).toMatch(/not cited|every item|at least one/i);
  });
});
