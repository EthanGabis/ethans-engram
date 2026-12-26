// Codex renderer tests. Mirrors the claude/openclaw conversation shapes:
//   user_said   → "${journalKeeper} said: \"...\""   (fallback "The user")
//   agent_said  → "[${model-sans-claude/gpt-prefix}] \"...\""  (no bracket when no model)
//
// See src/connectors/codex/render.ts. The codex adapter/normalizer haven't
// shipped yet, but the renderer stub must exist so the renderer-mandatory
// contract holds when the first event lands.

import { describe, it, expect } from "bun:test";
import { codexRenderer } from "../../../src/connectors/codex/render";
import type { Event, UserIdentity } from "../../../src/types";

function mkUser(name: string = "Ethan"): UserIdentity {
  return { primary: { email: "ethan@example.com", name }, aliases: [] };
}

function evt(type: string, payload: Record<string, unknown>): Event {
  return { ts: 1_780_000_000, source: "codex", type, payload, subjects: [] };
}

describe("codexRenderer", () => {
  it("user_said with journal-keeper → '${name} said: \"...\"'", () => {
    const out = codexRenderer(evt("user_said", { text: "fix the thing" }), { user: mkUser() });
    expect(out).toBe(`Ethan said: "fix the thing"`);
  });

  it("user_said without ctx.user → 'The user said: \"...\"'", () => {
    const out = codexRenderer(evt("user_said", { text: "fix the thing" }), {});
    expect(out).toBe(`The user said: "fix the thing"`);
  });

  it("agent_said strips 'gpt-' prefix → '[5-pro] \"...\"'", () => {
    const out = codexRenderer(evt("agent_said", {
      model: "gpt-5-pro",
      text: "sure thing",
    }), {});
    expect(out).toBe(`[5-pro] "sure thing"`);
  });

  it("agent_said strips 'claude-' prefix → '[opus-4.7] \"...\"'", () => {
    const out = codexRenderer(evt("agent_said", {
      model: "claude-opus-4.7",
      text: "ok",
    }), {});
    expect(out).toBe(`[opus-4.7] "ok"`);
  });

  it("agent_said without model → '\"...\"' (no prefix)", () => {
    const out = codexRenderer(evt("agent_said", { text: "ok" }), {});
    expect(out).toBe(`"ok"`);
  });
});
