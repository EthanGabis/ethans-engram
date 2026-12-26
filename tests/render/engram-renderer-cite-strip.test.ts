// Regression coverage for the cite-strip step inside engramRenderer.
//
// Bug: at non-atom grains, the parent narrator was occasionally copying
// child-grain cite tokens (#eccy, #ec7k) directly into its own narration
// instead of using its own #N positional cites. Root cause: the renderer
// passed atom content through verbatim, and atom content carries renew-style
// short-id cite prefixes on every sentence. Fix: strip leading cite blocks
// from every line of child content before composing the rendered row.

import { describe, test, expect } from "bun:test";
import { renderTimeline } from "../../src/render/timeline";
import type { Event } from "../../src/types";

function rollup(
  ts: number,
  type:
    | "atom_narrated"
    | "tick_narrated"
    | "session_narrated"
    | "day_narrated"
    | "week_narrated",
  payload: Record<string, unknown>,
): Event {
  return {
    ts,
    source: "engram",
    type,
    active: false,
    payload,
  } as Event;
}

describe("engramRenderer cite strip", () => {
  test("strips renew-style short-id prefix from atom content (multi-line)", () => {
    // Real-shape atom content: sentences.join("\n"), each line starts with
    // a #XXXX short-id (or #XXXX, #YYYY combined cite).
    const ev = rollup(1_700_000_000, "atom_narrated", {
      coord: "A-15797",
      content:
        "#ec6s Ethan Gabis said: 'Continue from where you left off.'\n" +
        "#ec6t, #ec6u Ethan Gabis asked how to be sure all connectors work.",
      summary: "#ec6s, #ec6t, #ec6u Ethan continued and asked about connectors.",
    });
    const out = renderTimeline([ev]);
    expect(out).not.toContain("[A-15797]"); // coord prefix dropped in c84f4c2 (collided with [subagent] convention); coord is DB-reachable
    expect(out).not.toMatch(/#ec6[stu]/);
    expect(out).toContain("Ethan Gabis said");
    expect(out).toContain("asked how to be sure");
  });

  test("strips positional #N prefix (engram-native form)", () => {
    const ev = rollup(1_700_000_000, "session_narrated", {
      coord: "S-1778663700",
      content:
        "#1 Alice noted that she was starting the meeting.\n" +
        "#2, #3 Bob replied; Alice shared the agenda.",
    });
    const out = renderTimeline([ev]);
    expect(out).not.toContain("[S-1778663700]"); // coord prefix dropped in c84f4c2
    expect(out).not.toMatch(/#\d/);
    expect(out).toContain("Alice noted");
    expect(out).toContain("Bob replied");
  });

  test("falls back to summary when content is absent and still strips cites", () => {
    const ev = rollup(1_700_000_000, "session_narrated", {
      coord: "S-1234",
      summary: "#1, #2 Session covered topic X and topic Y.",
    });
    const out = renderTimeline([ev]);
    expect(out).not.toContain("[S-1234]"); // coord prefix dropped in c84f4c2
    expect(out).not.toContain("#1");
    expect(out).toContain("Session covered topic X");
  });

  test("leaves text untouched when no leading cite is present", () => {
    const ev = rollup(1_700_000_000, "session_narrated", {
      coord: "S-1234",
      content: "Plain prose with no cite prefix at all.",
    });
    const out = renderTimeline([ev]);
    expect(out).toContain("Plain prose with no cite prefix at all.");
  });

  test("preserves mid-sentence hashtags and # characters (only LEADING cite blocks are stripped)", () => {
    // The regex anchors to ^ in multiline mode — `#tag` mid-sentence must
    // survive. If we ever loosen to a global strip, this fails immediately.
    const ev = rollup(1_700_000_000, "session_narrated", {
      coord: "S-1234",
      content: "#1 Discussion about issue #4521 and the #hot-take channel.",
    });
    const out = renderTimeline([ev]);
    expect(out).toContain("Discussion about issue #4521");
    expect(out).toContain("#hot-take channel");
    expect(out).not.toMatch(/^\[S-1234\] #1 /);
  });

  test("strips cite prefix from passive_summary one_line? NO — passive_summary uses one_line verbatim", () => {
    // Defensive doc-test: passive_summary takes a different branch in the
    // renderer (no cite stripping). Its content is pre-formatted by
    // buildPassiveRollup ("← email from X: subject") and never carries cite
    // tokens. If this ever changes, revisit the strip site placement.
    const ev = rollup(1_700_000_000, "passive_summary" as any, {
      one_line: "← email from foo@bar.com: subject line",
    });
    const out = renderTimeline([ev]);
    expect(out).toContain("← email from foo@bar.com");
  });
});

describe("renderTimeline numberItems option", () => {
  // Without #N prefixes, the grain narrators (tick/session/day/week) hallucinate
  // cites from whatever numeric-looking token appears first per line — typically
  // the rendered HH:MM column. This is the bug that produced `#13:04, #13:06`
  // in tick narrations. The option is opt-in so test-shape callers stay
  // unaffected.
  test("default: NO numbering — rows render with HH:MM but no #N prefix", () => {
    const ev1 = rollup(1_700_000_000, "atom_narrated", {
      coord: "A-1", content: "First event.",
    });
    const ev2 = rollup(1_700_000_900, "atom_narrated", {
      coord: "A-2", content: "Second event.",
    });
    const out = renderTimeline([ev1, ev2]);
    // No #N prefixes when option is omitted.
    expect(out).not.toMatch(/^#\d/m);
    expect(out).not.toContain("[A-1]"); // coord prefix dropped in c84f4c2
    expect(out).not.toContain("[A-2]");
  });

  test("numberItems:true — prepends #1, #2, ... to each non-empty row", () => {
    const ev1 = rollup(1_700_000_000, "atom_narrated", {
      coord: "A-1", content: "First event.",
    });
    const ev2 = rollup(1_700_000_900, "atom_narrated", {
      coord: "A-2", content: "Second event.",
    });
    const ev3 = rollup(1_700_001_800, "atom_narrated", {
      coord: "A-3", content: "Third event.",
    });
    const out = renderTimeline([ev1, ev2, ev3], undefined, undefined, { numberItems: true });
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^#1 /);
    expect(lines[1]).toMatch(/^#2 /);
    expect(lines[2]).toMatch(/^#3 /);
  });

  test("numberItems:true with empty events — returns empty string", () => {
    expect(renderTimeline([], undefined, undefined, { numberItems: true })).toBe("");
  });

  test("numberItems:true keeps cite-strip behavior — child cites stripped AFTER #N prefix added", () => {
    // End-to-end: atom content has its own #ec6t cite prefix, gets stripped,
    // then THIS layer prepends its own #1 cite. No leakage of child cites.
    const ev = rollup(1_700_000_000, "atom_narrated", {
      coord: "A-15797",
      content: "#ec6t, #ec6u Ethan Gabis asked how to be sure connectors work.",
    });
    const out = renderTimeline([ev], undefined, undefined, { numberItems: true });
    expect(out).toMatch(/^#1 /);
    expect(out).not.toMatch(/#ec6[tu]/);
    expect(out).toContain("Ethan Gabis asked how to be sure connectors work.");
  });
});
