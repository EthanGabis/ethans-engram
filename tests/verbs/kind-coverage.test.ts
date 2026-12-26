// CI guard: every dispatched CLI verb must be classified.
//
// `DISPATCHED_VERBS` lists every top-level verb the CLI dispatcher accepts.
// `AUTOLOG_EXEMPT` lists verbs that NEVER auto-log as reads (writes, ops,
// setup verbs). `KIND_BY_CMD` classifies the rest into anchor categories
// (lego_read / search / coverage / stats / other).
//
// A new verb added to the dispatcher without classification would silently
// degrade auto-ref capture (default kind is "other", which getLastReadContext
// excludes from the lego-read anchor). This test fails loudly so the verb
// must be classified before merge.

import { test, expect } from "bun:test";
import { DISPATCHED_VERBS } from "../../src/cli/index";
import { AUTOLOG_EXEMPT, KIND_BY_CMD, classifyKind } from "../../src/verbs/auto-log";
import { VERB_REGISTRY } from "../../src/verbs/registry";

test("every dispatched CLI verb is either AUTOLOG_EXEMPT or in KIND_BY_CMD", () => {
  const unclassified: string[] = [];
  for (const verb of DISPATCHED_VERBS) {
    if (AUTOLOG_EXEMPT.has(verb)) continue;
    if (Object.prototype.hasOwnProperty.call(KIND_BY_CMD, verb)) continue;
    unclassified.push(verb);
  }
  expect(
    unclassified,
    `Unclassified verbs in DISPATCHED_VERBS — add to AUTOLOG_EXEMPT (writes/ops) or KIND_BY_CMD (reads): ${unclassified.join(", ")}`,
  ).toEqual([]);
});

test("every HTTP verb's bare name is either AUTOLOG_EXEMPT or in KIND_BY_CMD", () => {
  // The HTTP server logs reads via maybeLogAgentRead with a per-verb
  // `cmd` token. For verbs where computeLogCmd in server.ts substitutes
  // a coord/period token (period/lego/prev/next/event), classifyKind's
  // pattern-match fallback handles them. For everything else, the bare
  // verb name (without `engram_` prefix) must be classified.
  const SUBSTITUTED = new Set(["period", "lego", "prev", "next", "event"]);
  const unclassified: string[] = [];
  for (const verb of VERB_REGISTRY) {
    if (verb.annotations.readOnlyHint !== true) continue; // writes don't auto-log
    const bare = verb.name.replace(/^engram_/, "");
    if (SUBSTITUTED.has(bare)) continue;
    if (AUTOLOG_EXEMPT.has(bare)) continue;
    if (Object.prototype.hasOwnProperty.call(KIND_BY_CMD, bare)) continue;
    unclassified.push(bare);
  }
  expect(
    unclassified,
    `HTTP read verbs need their bare name in AUTOLOG_EXEMPT, KIND_BY_CMD, or the computeLogCmd substitution set: ${unclassified.join(", ")}`,
  ).toEqual([]);
});

test("classifyKind recognizes coord-shape tokens as lego_read", () => {
  // the HTTP server logs cmd as the user's coord token (e.g.
  // 'D-2026-04-26' for engram_lego). classifyKind must treat these as
  // lego_read so getLastReadContext's kind='lego_read' filter doesn't
  // drop them, breaking auto-ref capture.
  expect(classifyKind("D-2026-04-26")).toBe("lego_read");
  expect(classifyKind("W-2026-04-12")).toBe("lego_read");
  expect(classifyKind("S-1700000000")).toBe("lego_read");
  expect(classifyKind("3d")).toBe("lego_read");
  expect(classifyKind("2w")).toBe("lego_read");
  // Dotted date-coords (new tree interface): day, day+path, week-prefixed.
  expect(classifyKind("8.6.2026")).toBe("lego_read");
  expect(classifyKind("8.6.2026.1.2")).toBe("lego_read");
  expect(classifyKind("29.5.2026")).toBe("lego_read");
  expect(classifyKind("W.8.6.2026")).toBe("lego_read");
  expect(classifyKind("W.29.5.2026")).toBe("lego_read");
  // Negative cases — not coord-shaped
  expect(classifyKind("e85")).toBe("other");
  expect(classifyKind("xyz")).toBe("other");
});

test("KIND_BY_CMD includes at least one lego_read entry (anchor category must exist)", () => {
  const legoReadVerbs = Object.entries(KIND_BY_CMD)
    .filter(([, kind]) => kind === "lego_read")
    .map(([verb]) => verb);
  expect(legoReadVerbs.length).toBeGreaterThan(0);
});

