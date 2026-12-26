import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { BASE_PROMPT, GRAIN_NOTE_DELIMITER } from "../../src/narrate/base-prompt";
import { ATOM_SYSTEM_PROMPT } from "../../src/narrate/atom-prompt";
import { CLUSTER_SYSTEM_PROMPT } from "../../src/narrate/cluster-prompt";
import { DAY_SYSTEM_PROMPT } from "../../src/narrate/day-prompt";
import { WEEK_SYSTEM_PROMPT } from "../../src/narrate/week-prompt";

// Task 2.3 — "Rewrite the prompts (exact text)" contract guard.
//
// This file locks the structural invariants the patch promises:
//   - the new output-contract block (one direct line / short paragraph),
//   - the continuity-guardrail CONTEXT line,
//   - the shared NAME IT, DON'T PASTE IT rule on every NOTE,
//   - the cut of SENTENCE SHAPE + the old {summary, sentences} envelope +
//     per-grain coverage rules,
//   - NO Hebrew character anywhere in any prompt file,
//   - NO legacy `PRIOR:` block reference anywhere in src/narrate.

const NOTE = (full: string) => full.split(GRAIN_NOTE_DELIMITER)[1]!;
const HEBREW = /[֐-׿]/; // Hebrew Unicode block

const PROMPT_FILES = [
  "base-prompt.ts",
  "atom-prompt.ts",
  "cluster-prompt.ts",
  "day-prompt.ts",
  "week-prompt.ts",
].map((f) => join(import.meta.dir, "../../src/narrate", f));

describe("Task 2.3 — BASE_PROMPT output contract + CONTEXT line", () => {
  it("declares the one-line / short-paragraph output contract", () => {
    expect(BASE_PROMPT).toContain("You write ONE thing for this period at your grain");
    expect(BASE_PROMPT).toContain("preserved separately and VERBATIM");
  });

  it("drops the legacy {summary, sentences} envelope and SENTENCE SHAPE rule", () => {
    expect(BASE_PROMPT).not.toContain("{summary, sentences}");
    expect(BASE_PROMPT).not.toContain("SENTENCE SHAPE");
    expect(BASE_PROMPT).not.toContain("ROLE APPLIES EQUALLY");
  });

  it("describes CONTEXT as the immediately-preceding sibling, used only to resolve references", () => {
    expect(BASE_PROMPT).toContain("the narration of the immediately-preceding sibling");
    expect(BASE_PROMPT).toContain("Use it ONLY to resolve references");
    expect(BASE_PROMPT).toContain("never cite it");
  });

  it("scopes cites to atom + cluster grains only and to the ITEMS list", () => {
    expect(BASE_PROMPT).toContain("Cite format (atom + cluster grains only)");
    expect(BASE_PROMPT).toContain("pointing ONLY at items in the ITEMS list");
  });

  it("keeps the role-as-factual-compression guardrail (re-worded)", () => {
    expect(BASE_PROMPT).toContain("ROLE APPLIES TO EVERY WORD YOU WRITE");
  });

  it("keeps the load-bearing BASE invariants verbatim", () => {
    expect(BASE_PROMPT).toContain("RE-EXPERIENCE");
    expect(BASE_PROMPT).toContain("ACTORS");
    expect(BASE_PROMPT).toContain("REGISTER");
    expect(BASE_PROMPT).toContain("AGENCY");
    expect(BASE_PROMPT).toContain("FAITHFULNESS");
    expect(BASE_PROMPT).toContain("EXAMPLES vs DATA");
    expect(BASE_PROMPT).toContain("CODE & NUMBERS");
    expect(BASE_PROMPT).toContain("Strict JSON only");
  });
});

describe("shared NAME IT, DON'T PASTE IT rule", () => {
  it("reaches the atom / cluster / day / week prompts", () => {
    for (const full of [ATOM_SYSTEM_PROMPT, CLUSTER_SYSTEM_PROMPT, DAY_SYSTEM_PROMPT, WEEK_SYSTEM_PROMPT]) {
      expect(full).toContain("NAME IT, DON'T PASTE IT");
    }
  });
});

describe("Task 2.3 — atom NOTE", () => {
  it("drops COMPRESSION/every-item-cited and the Hebrew example + its callout", () => {
    const note = NOTE(ATOM_SYSTEM_PROMPT);
    expect(note).not.toContain("every item MUST appear in at least one");
    expect(note).not.toContain("Notice in #2");
  });

  it("keeps the one-line framing and the Damn GOOD/BAD reminder", () => {
    const note = NOTE(ATOM_SYSTEM_PROMPT);
    expect(note).toContain("ONE direct line");
    expect(note).toContain("Damn");
  });

  it("emits the headline {summary, cite} shape in its example", () => {
    expect(ATOM_SYSTEM_PROMPT).toContain('"cite":"#2"');
  });
});

describe("Task 2.3 — cluster NOTE", () => {
  it("drops PARTITION/COMBINE-WITH-CARE/SUMMARY-recap framing", () => {
    const note = NOTE(CLUSTER_SYSTEM_PROMPT);
    expect(note).not.toContain("PARTITION");
    expect(note).not.toContain("COMBINE WITH CARE");
  });

  it("requires a concrete anchor and emits {threads, cite}", () => {
    const note = NOTE(CLUSTER_SYSTEM_PROMPT);
    expect(note).toContain("ANCHOR, DON'T INVENTORY");
    expect(note).toContain('{"threads":[');
  });
});

describe("Task 2.3 — day NOTE", () => {
  it("writes a short paragraph with no cite and drops the find-THREADS coverage rules", () => {
    const note = NOTE(DAY_SYSTEM_PROMPT);
    expect(note).toContain("NO INVENTION");
    expect(note).toContain("NO cite");
    expect(note).not.toContain("THREAD REALNESS");
    expect(note).not.toContain("EVERY item gets cited");
  });

  it("drops the stale [S-XXX] / [A-XXX] coord-prefix description", () => {
    const note = NOTE(DAY_SYSTEM_PROMPT);
    expect(note).not.toContain("[S-XXX]");
    expect(note).not.toContain("[A-XXX]");
  });
});

describe("Task 2.3 — week NOTE", () => {
  it("drops the dropping source and is a no-cite paragraph", () => {
    const note = NOTE(WEEK_SYSTEM_PROMPT);
    expect(note).not.toContain("NO requirement to cover every day");
    expect(note).not.toContain("Most days will NOT appear");
  });
});

describe("Task 2.3 — privacy + legacy-block invariants", () => {
  it("contains NO Hebrew character in any prompt file", () => {
    for (const path of PROMPT_FILES) {
      const src = readFileSync(path, "utf8");
      expect(HEBREW.test(src)).toBe(false);
    }
  });

  it("contains NO legacy PRIOR: block reference in src/narrate prompt files", () => {
    for (const path of PROMPT_FILES) {
      const src = readFileSync(path, "utf8");
      expect(src).not.toContain("PRIOR:");
    }
  });
});
