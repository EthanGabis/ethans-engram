import { describe, it, expect } from "bun:test";
import { WEEK_SYSTEM_PROMPT, buildWeekUserPrompt } from "../../src/narrate/week-prompt";
import { BASE_PROMPT, GRAIN_NOTE_DELIMITER } from "../../src/narrate/base-prompt";

describe("WEEK_SYSTEM_PROMPT", () => {
  it("is non-empty (>500 chars)", () => {
    expect(WEEK_SYSTEM_PROMPT.length).toBeGreaterThan(500);
  });

  it("starts with the canonical BASE_PROMPT", () => {
    expect(WEEK_SYSTEM_PROMPT.startsWith(BASE_PROMPT)).toBe(true);
  });

  it("contains the grain-note delimiter exactly once", () => {
    const matches = WEEK_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER);
    expect(matches.length).toBe(2);
  });

  it("ends with grain-specific WEEK framing — theme-finder", () => {
    const noteSection = WEEK_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER)[1]!;
    expect(noteSection).toContain("WEEK grain");
    expect(noteSection).toContain("THEME-finder");
    expect(noteSection).toContain("LEAD with what the week was ABOUT");
  });

  it("specifies strict JSON output envelope (inherited from base)", () => {
    expect(WEEK_SYSTEM_PROMPT).toContain("Strict JSON only");
    // Task 2.3: the legacy {summary, sentences} envelope was replaced by the
    // one-line / short-paragraph output contract.
    expect(WEEK_SYSTEM_PROMPT).toContain("You write ONE thing for this period at your grain");
  });

  it("inherits the AUDIENCE framing from base", () => {
    expect(WEEK_SYSTEM_PROMPT).toContain("RE-EXPERIENCE");
  });

  it("writes a short no-cite paragraph at week grain (Task 2.3 — dropping source removed)", () => {
    const noteSection = WEEK_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER)[1]!;
    expect(noteSection).toContain("COMPLETE SENTENCES");
    expect(noteSection).toContain("NO cite");
    expect(noteSection).not.toContain("NO requirement to cover every day");
  });
});

describe("buildWeekUserPrompt", () => {
  it("formats ITEMS-only prompt when no user or context", () => {
    const result = buildWeekUserPrompt({ items: "#1 [D-101] day summary" });
    expect(result).toBe("ITEMS:\n#1 [D-101] day summary");
  });

  it("starts with ITEMS: when no user block", () => {
    const result = buildWeekUserPrompt({ items: "#1 foo\n#2 bar" });
    expect(result.startsWith("ITEMS:")).toBe(true);
  });

  it("includes USER block when user is provided", () => {
    const result = buildWeekUserPrompt({ user: "alice", items: "#1 foo" });
    expect(result).toContain("USER:\nalice\n\n");
    expect(result.startsWith("USER:\nalice\n\n")).toBe(true);
    expect(result).toContain("ITEMS:\n#1 foo");
  });

  it("appends CONTEXT block when context is provided", () => {
    const result = buildWeekUserPrompt({
      items: "#1 foo",
      context: "prior week narration",
    });
    expect(result).toContain("\n\nCONTEXT:\nprior week narration");
  });

  it("omits CONTEXT block when context is empty string", () => {
    const result = buildWeekUserPrompt({ items: "#1 foo", context: "" });
    expect(result).not.toContain("CONTEXT:");
  });

  it("omits CONTEXT block when context is undefined", () => {
    const result = buildWeekUserPrompt({ items: "#1 foo" });
    expect(result).not.toContain("CONTEXT:");
  });

  it("combines user + items + context in correct order (USER → ITEMS → CONTEXT)", () => {
    const result = buildWeekUserPrompt({
      user: "alice",
      items: "#1 foo",
      context: "prior",
    });
    const userIdx = result.indexOf("USER:");
    const itemsIdx = result.indexOf("ITEMS:");
    const ctxIdx = result.indexOf("CONTEXT:");
    expect(userIdx).toBeLessThan(itemsIdx);
    expect(itemsIdx).toBeLessThan(ctxIdx);
  });
});
