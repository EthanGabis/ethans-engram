// The retry loop for cites in defaultNarrate (service.ts):
//
//   1. When sentences have missing, extra or duplicate cites, it asks again with buildCiteFeedback in
//      the user message.
//   2. It returns the text of the good second attempt, not of the first.
//
// `callOllamaForGrain` is an alias of `callOllamaForAtom` in ollama-json.ts, and mock.module resolves the
// alias through its source, so both names point to the same stub.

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
