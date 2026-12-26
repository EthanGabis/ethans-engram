// Integration test for the cite-retry loop in defaultNarrate (service.ts,
// modified Phase 2.2 / 2026-05-27). Verifies end-to-end that:
//
//   1. When the model emits sentences with missing/extra/duplicate cites,
//      defaultNarrate detects it via validateCites and re-prompts with
//      buildCiteFeedback inserted into the user message.
//   2. A clean second-attempt response is returned as ok:true with the
//      clean content/summary, not the bad first attempt.
//
// Why this test exists: Phase 2.2 swapped the retry-loop validator from
// validateInlineCites (structural only) to validateCites (partition
// semantics — missing/extra/duplicates). The contract that matters for
// callers is "we retry on bad cites and surface the clean attempt." This
// test pins that contract so future edits to the loop can't silently
// regress it.
//
// Mock contract (per the harness-discovered alias quirk in
// tests/narrate/cite-validate.test.ts): `ollama-json.ts` exports
// `callOllamaForGrain` as an ALIAS of `callOllamaForAtom` (line 257:
// `export { callOllamaForAtom as callOllamaForGrain }`). Bun's mock.module
// resolves the alias through the source binding, so we point BOTH exported
// names at the same stub to make the mock robust regardless of which
// name the SUT happens to import. `service.ts` imports
// `callOllamaForGrain`; this still works because mock.module replaces the
// module-level export map wholesale.

import { mock, describe, it, expect, beforeEach } from "bun:test";

// Scripted-queue mock: each test seeds `stubResponses` and the stub pops
// from the front on each call. Capture the user prompt each time so we
// can assert the retry attempt carried the feedback text.
interface StubCall {
  system: string;
  user: string;
}
let stubResponses: Array<{ raw: string }> = [];
const stubCalls: StubCall[] = [];

const stubCall = async (system: string, user: string) => {
  stubCalls.push({ system, user });
  const next = stubResponses.shift();
  if (!next) throw new Error("stub queue exhausted — test forgot to seed a response");
  return {
    ok: true,
    result: {
      raw: next.raw,
      ms: 1,
      loadDurationMs: 0,
      evalCount: 0,
      promptEvalCount: 0,
    },
  };
};

// IMPORTANT: install the mock BEFORE importing the SUT. Bun's mock.module
// is hoisted at the file level, but to keep the dependency order explicit
// the SUT import sits below this call.
mock.module("../../src/narrate/ollama-json", () => ({
  callOllamaForGrain: stubCall,
  callOllamaForAtom: stubCall,
}));

import { defaultNarrate, type NarrateRequest } from "../../src/replay/service";

beforeEach(() => {
  stubResponses = [];
  stubCalls.length = 0;
});

// Build a minimal NarrateRequest with the fields defaultNarrate actually
// consults at session grain. The timeline is the only field that drives
// itemCount (defaultNarrate's `countItems` regex `^#\d+ /gm` counts the
// leading `#N ` prefixes in the rendered timeline string).
function makeReq(timeline: string): NarrateRequest {
  return {
    grain: "session",
    coord: "S-TEST",
    timeline,
    priorText: "",
    userContext: "Test User",
  };
}

describe("defaultNarrate retry integration", () => {
  it("retries an empty headline with feedback and returns the clean second attempt", async () => {
    const timeline = "#1 first event\n#2 second event\n#3 third event";
    stubResponses = [
      { raw: JSON.stringify({ summary: "" }) },
      { raw: JSON.stringify({ summary: "clean second pass", cite: "#1, #3" }) },
    ];

    const result = await defaultNarrate(makeReq(timeline));

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("clean second pass");
    // The body is assembled by code from every child; the model only adds a title.
    expect(result.content).toBe(timeline);
    expect(stubCalls.length).toBe(2);
    expect(stubCalls[0]!.user).not.toContain("is empty");
    expect(stubCalls[1]!.user).toContain("`summary` is empty");
  });

  it("retries a cite that points past the last item", async () => {
    stubResponses = [
      { raw: JSON.stringify({ summary: "bad cite", cite: "#9" }) },
      { raw: JSON.stringify({ summary: "good cite", cite: "#2" }) },
    ];

    const result = await defaultNarrate(makeReq("#1 a\n#2 b"));

    expect(result.summary).toBe("good cite");
    expect(stubCalls.length).toBe(2);
    expect(stubCalls[1]!.user).toContain("#9");
  });
});
