import { describe, it, expect } from "bun:test";
import { CLUSTER_SYSTEM_PROMPT, buildClusterUserPrompt } from "../../src/narrate/cluster-prompt";
import { BASE_PROMPT, GRAIN_NOTE_DELIMITER } from "../../src/narrate/base-prompt";

describe("CLUSTER_SYSTEM_PROMPT", () => {
  it("starts with the canonical BASE_PROMPT", () => {
    expect(CLUSTER_SYSTEM_PROMPT.startsWith(BASE_PROMPT)).toBe(true);
  });

  it("contains the grain-note delimiter exactly once", () => {
    const matches = CLUSTER_SYSTEM_PROMPT.split(GRAIN_NOTE_DELIMITER);
    expect(matches.length).toBe(2);
  });

  it("contains CLUSTER grain framing words", () => {
    expect(CLUSTER_SYSTEM_PROMPT).toContain("CLUSTER");
    // The cluster emits one sentence per thread, each with a concrete anchor.
    expect(CLUSTER_SYSTEM_PROMPT).toContain("NAME IT, DON'T PASTE IT");
    expect(CLUSTER_SYSTEM_PROMPT).toContain("ANCHOR, DON'T INVENTORY");
  });

  it("specifies strict JSON output envelope (inherited from base)", () => {
    expect(CLUSTER_SYSTEM_PROMPT).toContain("Strict JSON only");
  });
});

describe("buildClusterUserPrompt", () => {
  it("includes USER and ITEMS blocks when user is provided", () => {
    const result = buildClusterUserPrompt({ user: "Ethan", items: "#1 foo" });
    expect(result).toBe("USER:\nEthan\n\nITEMS:\n#1 foo");
  });

  it("appends CONTEXT block when context is provided", () => {
    const result = buildClusterUserPrompt({
      items: "#1 foo",
      context: "prior",
    });
    expect(result).toBe("ITEMS:\n#1 foo\n\nCONTEXT:\nprior");
    expect(result).toContain("\n\nCONTEXT:\nprior");
  });
});
