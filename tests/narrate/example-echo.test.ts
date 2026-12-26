// Example-echo validator (2026-08-07): rejects narrations that copy the prompt
// example's angle-bracket placeholder slots. Fixture = the REAL observed failure
// (LifeBench fenghaoran bake, S-2025-01-07T13:23, 3/454 clusters).
import { describe, expect, it } from "bun:test";
import { validateExampleEcho, buildRetryFeedback } from "../../src/narrate/validate";
import { buildRetryFeedback as buildRetryFeedbackAtomPrompt } from "../../src/narrate/atom-prompt";

const REAL_ECHO =
  "<actor-a> studied <topic-1>, explored <concept-2> with <model-x>, and reviewed <strategy-y>. <actor-b> sent <message-z>.";
const REAL_ITEMS =
  "#1 13:23-13:23 — Feng Haoran discussed their study of liability-driven investment strategies from CFA Level III\n" +
  "#2 13:23-13:24 — Feng Haoran asked about the practical risks of convexity mismatch in immunization";

describe("validateExampleEcho", () => {
  it("flags the real observed placeholder echo", () => {
    const r = validateExampleEcho(REAL_ECHO, REAL_ITEMS);
    expect(r.ok).toBe(false);
    if (!r.ok && r.failure.kind === "example_echo") {
      expect(r.failure.tokens).toContain("<actor-a>");
      expect(r.failure.tokens).toContain("<message-z>");
    } else {
      throw new Error("expected example_echo failure");
    }
  });

  it("passes a clean narration", () => {
    expect(validateExampleEcho("Feng Haoran studied CFA immunization strategies with the assistant.", REAL_ITEMS).ok).toBe(true);
  });

  it("never flags slot-shaped tokens copied from the source", () => {
    const items = "#1 10:00 — Ethan renamed the component to <my-widget> in the design system";
    expect(validateExampleEcho("Ethan renamed the component to <my-widget>.", items).ok).toBe(true);
  });

  it("never flags single-word brackets (html tags, <time>, <div>)", () => {
    expect(validateExampleEcho("The page wraps the clock in a <time> element inside a <div>.", REAL_ITEMS).ok).toBe(true);
  });

  it("reports each token once", () => {
    const r = validateExampleEcho("<actor-a> did X. <actor-a> did Y.", REAL_ITEMS);
    if (!r.ok && r.failure.kind === "example_echo") expect(r.failure.tokens).toEqual(["<actor-a>"]);
    else throw new Error("expected example_echo failure");
  });

  it("both retry-feedback builders name the tokens and the rewrite instruction", () => {
    const failure = { kind: "example_echo" as const, tokens: ["<actor-a>", "<topic-1>"], raw: REAL_ECHO };
    for (const fb of [buildRetryFeedback(failure), buildRetryFeedbackAtomPrompt(failure)]) {
      expect(fb).toContain("<actor-a>");
      expect(fb).toContain("ITEMS");
      expect(fb.toLowerCase()).toContain("placeholder");
    }
  });
});
