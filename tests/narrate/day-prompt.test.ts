import { describe, it, expect } from "bun:test";
import { DAY_SYSTEM_PROMPT, buildDayUserPrompt } from "../../src/narrate/day-prompt";
import { BASE_PROMPT, GRAIN_NOTE_DELIMITER } from "../../src/narrate/base-prompt";

describe("DAY_SYSTEM_PROMPT", () => {
  it("is non-empty (>500 chars)", () => {
    expect(DAY_SYSTEM_PROMPT.length).toBeGreaterThan(500);
  });

  it("starts with the canonical BASE_PROMPT", () => {
    expect(DAY_SYSTEM_PROMPT.startsWith(BASE_PROMPT)).toBe(true);
  });

  it("contains the grain-note delimiter exactly once", () => {
    const matches = DAY_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER);
    expect(matches.length).toBe(2);
  });

  it("ends with grain-specific DAY framing — chronicler + short no-cite paragraph", () => {
    const noteSection = DAY_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER)[1]!;
    expect(noteSection).toContain("DAY grain");
    expect(noteSection).toContain("CHRONICLER");
    expect(noteSection).toContain("NO INVENTION");
    expect(noteSection).toContain("NO cite");
    expect(noteSection).not.toContain("there is NO target number");
  });

  it("specifies strict JSON output envelope (inherited from base)", () => {
    expect(DAY_SYSTEM_PROMPT).toContain("Strict JSON only");
    // Task 2.3: the legacy {summary, sentences} envelope was replaced by the
    // one-line / short-paragraph output contract.
    expect(DAY_SYSTEM_PROMPT).toContain("You write ONE thing for this period at your grain");
  });

  it("inherits the AUDIENCE framing from base", () => {
    expect(DAY_SYSTEM_PROMPT).toContain("RE-EXPERIENCE");
    expect(DAY_SYSTEM_PROMPT).toContain("Strip every adjective");
  });

  it("no longer carries the stale [S-XXX] / [A-XXX] coord-prefix description (Task 2.3)", () => {
    const noteSection = DAY_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER)[1]!;
    expect(noteSection).not.toContain("[S-XXX]");
    expect(noteSection).not.toContain("[A-XXX]");
  });
});

describe("buildDayUserPrompt", () => {
  it("formats ITEMS-only prompt when no other opts", () => {
    const result = buildDayUserPrompt({ items: "#1 [S-001] session summary" });
    expect(result).toBe("ITEMS:\n#1 [S-001] session summary");
  });

  it("starts with ITEMS: when no user, groups, or channels", () => {
    const result = buildDayUserPrompt({ items: "#1 foo\n#2 bar" });
    expect(result.startsWith("ITEMS:")).toBe(true);
  });

  it("includes USER block when user is provided", () => {
    const result = buildDayUserPrompt({ user: "alice", items: "#1 foo" });
    expect(result).toContain("USER:\nalice\n\n");
    expect(result.startsWith("USER:\nalice\n\n")).toBe(true);
    expect(result).toContain("ITEMS:\n#1 foo");
  });

  it("appends CONTEXT block when context is provided", () => {
    const result = buildDayUserPrompt({
      items: "#1 foo",
      context: "prior day narration",
    });
    expect(result).toContain("\n\nCONTEXT:\nprior day narration");
  });

  it("omits CONTEXT block when context is empty string", () => {
    const result = buildDayUserPrompt({ items: "#1 foo", context: "" });
    expect(result).not.toContain("CONTEXT:");
  });

  it("orders blocks: USER → ITEMS → CONTEXT", () => {
    const result = buildDayUserPrompt({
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
