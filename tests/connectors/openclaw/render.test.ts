// OpenClaw renderer tests. Same shape as claude/codex conversation events:
//   user_said   → "${journalKeeper} said: \"...\""   (fallback "The user")
//   agent_said  → "[${model-sans-claude/gpt-prefix}] \"...\""  (no bracket when no model)
//
// See src/connectors/openclaw/render.ts.

import { describe, it, expect } from "bun:test";
import { openclawRenderer } from "../../../src/connectors/openclaw/render";
import type { Event, UserIdentity } from "../../../src/types";

function mkUser(name: string = "Ethan"): UserIdentity {
  return { primary: { email: "ethan@example.com", name }, aliases: [] };
}

function evt(type: string, payload: Record<string, unknown>): Event {
  return { ts: 1_780_000_000, source: "openclaw", type, payload, subjects: [] };
}

describe("openclawRenderer", () => {
  it("user_said with journal-keeper → '${name} said: \"...\"'", () => {
    const out = openclawRenderer(evt("user_said", { text: "hello agent" }), { user: mkUser() });
    expect(out).toBe(`Ethan said: "hello agent"`);
  });

  it("user_said without ctx.user → 'The user said: \"...\"'", () => {
    const out = openclawRenderer(evt("user_said", { text: "hello agent" }), {});
    expect(out).toBe(`The user said: "hello agent"`);
  });

  it("agent_said strips 'claude-' prefix → '[opus-4.7] \"...\"'", () => {
    const out = openclawRenderer(evt("agent_said", {
      model: "claude-opus-4.7",
      text: "reply",
    }), {});
    expect(out).toBe(`[opus-4.7] "reply"`);
  });

  it("agent_said strips 'gpt-' prefix → '[5-pro] \"...\"'", () => {
    const out = openclawRenderer(evt("agent_said", {
      model: "gpt-5-pro",
      text: "reply",
    }), {});
    expect(out).toBe(`[5-pro] "reply"`);
  });

  it("agent_said without model → '\"...\"' (no prefix)", () => {
    const out = openclawRenderer(evt("agent_said", { text: "reply" }), {});
    expect(out).toBe(`"reply"`);
  });
});
