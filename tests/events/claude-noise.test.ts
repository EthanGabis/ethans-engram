// isMachineNoise — content-based drop of machine-injected claude turns.
// (First dedicated test file for this module, added with the stop-hook
// ACTIVATION-echo rule, 2026-06-10.)

import { describe, expect, test } from "bun:test";
import { isMachineNoise } from "../../src/events/claude-noise";

describe("isMachineNoise", () => {
  test("stop-hook FEEDBACK re-fire is noise", () => {
    expect(isMachineNoise('Stop hook feedback:\n[do the thing until done]')).toBe(true);
  });

  test("stop-hook ACTIVATION echo is noise (2026-06-10 — was narrated in 26 atoms)", () => {
    expect(
      isMachineNoise('A session-scoped Stop hook is now active with condition: "make it work"'),
    ).toBe(true);
  });

  test("interrupt variants are noise", () => {
    expect(isMachineNoise("[Request interrupted by user]")).toBe(true);
    expect(isMachineNoise("[Request interrupted by user for tool use]")).toBe(true);
  });

  test("session-resume recap paste is noise", () => {
    expect(
      isMachineNoise("This session is being continued from a previous conversation that ran out of context."),
    ).toBe(true);
  });

  test("ordinary user speech mentioning hooks is NOT noise", () => {
    expect(isMachineNoise("can you set up a stop hook for me?")).toBe(false);
    expect(isMachineNoise("the Stop hook fired twice, why?")).toBe(false);
  });
});
