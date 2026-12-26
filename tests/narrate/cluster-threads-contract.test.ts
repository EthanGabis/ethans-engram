// Cluster THREADS contract (2026-06-10): the cluster prompt requests
// {"threads":["<one sentence per thread.>", …],"cite"} and validateSchema
// normalizes it into the canonical ParsedNarration (summary = elements joined
// with a space) so every downstream consumer is unchanged. Plus the
// final-fallback salvage for outputs that truncate MID-ARRAY (observed twice,
// deterministically, on a child carrying a giant inline shell command —
// 2026-06-10 replay of S-2026-05-29T13:00).

import { describe, it, expect } from "bun:test";
import { parseStrictJson, validateHeadline } from "../../src/narrate/validate";
import { CLUSTER_SYSTEM_PROMPT } from "../../src/narrate/cluster-prompt";

describe("threads envelope — schema normalization", () => {
  it("normalizes {threads, cite} into summary joined with a space", () => {
    const raw = JSON.stringify({
      threads: ["Fixed the queue bug in `q.ts`.", "Sent the invoice to the client."],
      cite: "#1, #2, #3",
    });
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("Fixed the queue bug in `q.ts`. Sent the invoice to the client.");
    expect(r.narration.cite).toBe("#1, #2, #3");
    // The normalized shape passes the existing headline validation untouched.
    expect(validateHeadline(r.narration, 3).ok).toBe(true);
  });

  it("trims elements and drops empty ones", () => {
    const r = parseStrictJson(JSON.stringify({ threads: ["  One thread.  ", "", "   "] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("One thread.");
  });

  it("rejects an all-empty threads array as a schema failure (retryable)", () => {
    const r = parseStrictJson(JSON.stringify({ threads: ["", "  "] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe("schema");
  });

  it("rejects non-string elements as a schema failure", () => {
    const r = parseStrictJson('{"threads":["ok.",42]}');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe("schema");
  });

  it("a {summary} envelope still parses exactly as before (atom/day/week unaffected)", () => {
    const r = parseStrictJson(JSON.stringify({ summary: "A plain headline.", cite: "#1" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("A plain headline.");
  });
});

describe("threads envelope — grain gating", () => {
  it("threads accepted at cluster grain, rejected at atom/day/week", () => {
    const raw = JSON.stringify({ threads: ["One thread."], cite: "#1" });
    expect(parseStrictJson(raw, { grain: "session" }).ok).toBe(true);
    expect(parseStrictJson(raw, { grain: "atom" }).ok).toBe(false);
    expect(parseStrictJson(raw, { grain: "day" }).ok).toBe(false);
    expect(parseStrictJson(raw, { grain: "week" }).ok).toBe(false);
    expect(parseStrictJson(raw).ok).toBe(true); // no grain = permissive (legacy callers)
  });

  it("model hedging — summary:null/'' alongside threads prefers the threads content", () => {
    for (const hedge of [null, ""]) {
      const r = parseStrictJson(JSON.stringify({ summary: hedge, threads: ["Real content."] }));
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.narration.summary).toBe("Real content.");
    }
  });
});

describe("threads envelope — truncation salvage", () => {
  it("recovers complete elements when the output truncates mid-array", () => {
    // The observed shape: good elements, then the model breaks its JSON inside
    // a later element (machine-noise child) and never closes the array.
    const raw =
      '{"threads":["First thread landed `fix-1`.","Second thread shipped the doc.","Third thread ran the command `grep -ho \'"type"';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("First thread landed `fix-1`. Second thread shipped the doc.");
  });

  it("recovers the cite when the array closed but the JSON broke after it", () => {
    const raw = '{"threads":["Only thread."],"cite":"#1, #2"  garbage with no closing brace';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("Only thread.");
    expect(r.narration.cite).toBe("#1, #2");
  });

  it("genuine garbage still fails to json_parse (retry path intact)", () => {
    const r = parseStrictJson("complete nonsense with no envelope at all");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe("json_parse");
  });
});

describe("threads salvage — review-proven repro cases (2026-06-10)", () => {
  it("LOSSLESS on the pair_state unescaped-inner-quote class (FIX-B parity)", () => {
    const raw = '{"threads":["the pair_state:"half_paired" fix landed in auth.ts."],"cite":"#1"}';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe('the pair_state:"half_paired" fix landed in auth.ts.');
    expect(r.narration.cite).toBe("#1");
  });

  it("a ']' inside element content does not abort the salvage", () => {
    const raw = '{"threads":["ran tests [3 failed] then "fixed" them.","good second thread landed cleanly."],"cite":"#1, #2"}';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe('ran tests [3 failed] then "fixed" them. good second thread landed cleanly.');
    expect(r.narration.cite).toBe("#1, #2");
  });

  it("a COMPLETE trailing element at the truncation point is kept", () => {
    const raw = '{"threads":["one landed `x.ts`.","two shipped PR #4."';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("one landed `x.ts`. two shipped PR #4.");
  });

  it("a quoted '\"cite\":' INSIDE element content is never captured as the cite", () => {
    const raw = '{"threads":["the child quoted "cite":"#9" verbatim in its summary.","second thread done."],"cite":"#1, #2"}';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.cite).toBe("#1, #2");
  });

  it("does NOT hijack a broken {summary} output that merely quotes the threads contract", () => {
    // engram narrates its own development — outputs legitimately QUOTE
    // '{"threads":[' mid-prose. The threads extractor must not fire on them.
    const raw = '{"summary":"Shipped the contract — clusters now emit {"threads":["one sentence."]} per the redesign and the run degener';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toContain("Shipped the contract");
  });

  it("escaped backslash content survives the unescape (no \\n → newline corruption)", () => {
    // Raw model output contains JSON-escaped backslashes: C:\\new (backslash,
    // backslash, n). The old chained unescape decoded that to backslash+REAL
    // newline; the single-pass unescape must yield the literal C:\new.
    const raw = '{"threads":["saved to C:\\\\new\\\\table.txt done."';
    const r = parseStrictJson(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.narration.summary).toBe("saved to C:\\new\\table.txt done.");
    expect(r.narration.summary).not.toContain("\n");
    expect(r.narration.summary).not.toContain("\t");
  });
});

describe("cluster prompt — threads contract shape", () => {
  it('requests the {"threads":[…]} output format', () => {
    expect(CLUSTER_SYSTEM_PROMPT).toContain('"threads"');
    expect(CLUSTER_SYSTEM_PROMPT).toContain("ONE sentence for ONE thread");
  });

  it("teaches structure with NO thread-count prior", () => {
    expect(CLUSTER_SYSTEM_PROMPT).toContain("one thread is normal");
    expect(CLUSTER_SYSTEM_PROMPT).toContain("The items decide");
  });

  it("keeps the GOOD/BAD anchor block (the examples ARE the prompt)", () => {
    expect(CLUSTER_SYSTEM_PROMPT).toContain("ANCHOR, DON'T INVENTORY");
    expect(CLUSTER_SYSTEM_PROMPT).toContain("GOOD:");
    expect(CLUSTER_SYSTEM_PROMPT).toContain("BAD:");
  });

  it("contains zero Hebrew characters (prompt example hygiene)", () => {
    expect(/[֐-׿]/.test(CLUSTER_SYSTEM_PROMPT)).toBe(false);
  });
});
