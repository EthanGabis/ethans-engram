// Tests for Task 3.2 (gershayim normalization) and Task 3.1 (script-novelty
// validator). Pure function tests — no LLM / Ollama / DB calls.

import { describe, test, expect } from "bun:test";
import { parseStrictJson } from "../../src/narrate/validate";
import { validateScriptNovelty } from "../../src/narrate/validate";

// ---------------------------------------------------------------------------
// Task 3.2 — gershayim normalization
// ---------------------------------------------------------------------------

describe("parseStrictJson — gershayim normalization (Task 3.2)", () => {
  test("parses ש\"ח without truncation", () => {
    // Without normalization, the ASCII " inside ש"ח terminates the JSON string
    // early and JSON.parse throws. With normalization the ״ is a safe content char.
    const raw = '{"summary":"paid 13514 ש"ח today","cite":"#1"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toContain("13514");
    // The summary must NOT be truncated at ש — it should continue past it.
    expect(result.narration.summary).not.toBe("paid 13514 ש");
    // The gershayim replacement should appear in place of the ASCII quote.
    expect(result.narration.summary).toContain("ש״ח");
  });

  test("leaves JSON delimiters untouched", () => {
    // JSON structural quotes are NOT between two Hebrew letters — no replacement.
    const raw = '{"summary":"hello world","cite":"#2"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toBe("hello world");
  });

  test("handles multiple gershayim in one string", () => {
    const raw = '{"summary":"cost ש"ח and also מ"ר","cite":"#1"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toContain("ש״ח");
    expect(result.narration.summary).toContain("מ״ר");
  });
});

// ---------------------------------------------------------------------------
// Task 3.1 — validateScriptNovelty
// ---------------------------------------------------------------------------

describe("validateScriptNovelty (Task 3.1)", () => {
  // --- CATCHES ---

  test("catches CJK contamination absent from source", () => {
    const result = validateScriptNovelty(
      "Phase 1.6 未开始 today",
      "Phase 1.6 not started today",
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    // All three CJK chars should be flagged.
    expect(result.offending).toContain("未");
    expect(result.offending).toContain("开");
    expect(result.offending).toContain("始");
  });

  test("catches Cyrillic not in source", () => {
    const result = validateScriptNovelty(
      "processed файл from server",
      "processed file from server",
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
  });

  // --- IGNORES (ok: true) ---

  test("Hebrew copied from source is allowed", () => {
    const result = validateScriptNovelty(
      "received from גל",
      "a message from גל arrived",
    );
    expect(result.ok).toBe(true);
  });

  test("gershayim ״ (punctuation, not a letter) is ignored", () => {
    // ״ is Unicode punctuation, not \p{L}, so it never fires.
    const result = validateScriptNovelty(
      "paid 13514 ש״ח",
      'paid 13514 ש"ח',
    );
    expect(result.ok).toBe(true);
  });

  test("em-dash is ignored (not a letter)", () => {
    const result = validateScriptNovelty(
      "did X — then Y",
      "X and Y",
    );
    expect(result.ok).toBe(true);
  });

  test("pure English summary is always ok", () => {
    const result = validateScriptNovelty(
      "Ethan reviewed the pull request and approved the deployment.",
      "review event triggered for PR #42",
    );
    expect(result.ok).toBe(true);
  });

  test("Arabic copied from source is allowed", () => {
    const result = validateScriptNovelty(
      "message from مرحبا group",
      "chat in مرحبا group arrived",
    );
    expect(result.ok).toBe(true);
  });

  test("Arabic NOT in source is flagged", () => {
    const result = validateScriptNovelty(
      "message from مرحبا group",
      "message from greeting group",
    );
    expect(result.ok).toBe(false);
  });

  test("curly quotes and symbols in summary are ignored", () => {
    const result = validateScriptNovelty(
      "Ethan said “hello” to the team",
      "Ethan said hello to the team",
    );
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FIX-B — English inner-quote repair (repairEnvelopeQuotes), 2026-06-07
// ---------------------------------------------------------------------------

describe("parseStrictJson — English inner-quote repair (FIX-B)", () => {
  test('recovers full summary when an English key:"value" leaks an unescaped quote', () => {
    // Real prod case: source text pair_state:"half_paired" copied into the summary.
    // The stray " terminates the JSON string early; the repair escapes it so the
    // FULL summary survives instead of truncating at `pair_state:`.
    const raw = '{"summary":"daemon stuck at pair_state:"half_paired" until re-auth","cite":"#1"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toContain("half_paired");
    expect(result.narration.summary).toContain("re-auth");
    expect(result.narration.summary).not.toBe("daemon stuck at pair_state:");
    expect(result.narration.cite).toBe("#1");
  });

  test("leaves a normal envelope untouched", () => {
    const raw = '{"summary":"plain text","cite":"#1"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toBe("plain text");
    expect(result.narration.cite).toBe("#1");
  });

  test("day/week envelope (no cite) with an inner quote still recovers", () => {
    const raw = '{"summary":"set mode:"strict" for the run"}';
    const result = parseStrictJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.narration.summary).toContain('mode:"strict"');
  });
});
