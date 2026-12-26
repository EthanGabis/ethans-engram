// Claude renderer tests. Three event types:
//   user_said   → "${journalKeeper} said: \"${text}\""  (fallback subject "The user")
//   agent_said  → "[${model-sans-'claude-'}] \"${text}\""  (no prefix when no model)
//   tool_called → tool-specific signature (Bash/Edit/Read/Grep/Task and a generic fallback)
//
// See src/connectors/claude/render.ts.

import { describe, it, expect } from "bun:test";
import { claudeRenderer } from "../../../src/connectors/claude/render";
import type { Event, UserIdentity } from "../../../src/types";

function mkUser(name: string = "Ethan"): UserIdentity {
  return { primary: { email: "ethan@example.com", name }, aliases: [] };
}

function evt(type: string, payload: Record<string, unknown>): Event {
  return { ts: 1_780_000_000, source: "claude", type, payload, subjects: [] };
}

describe("claudeRenderer — user_said", () => {
  it("with journal-keeper → '${name} said: \"...\"'", () => {
    const out = claudeRenderer(evt("user_said", { text: "hello" }), { user: mkUser() });
    expect(out).toBe(`Ethan said: "hello"`);
  });

  it("without ctx.user → 'The user said: \"...\"'", () => {
    const out = claudeRenderer(evt("user_said", { text: "hello" }), {});
    expect(out).toBe(`The user said: "hello"`);
  });
});

describe("claudeRenderer — agent_said", () => {
  it("with model strips 'claude-' prefix → '[opus-4.7] \"...\"'", () => {
    const out = claudeRenderer(evt("agent_said", {
      model: "claude-opus-4.7",
      text: "response",
    }), {});
    expect(out).toBe(`[opus-4.7] "response"`);
  });

  it("without model → '\"...\"' (no prefix)", () => {
    const out = claudeRenderer(evt("agent_said", { text: "response" }), {});
    expect(out).toBe(`"response"`);
  });
});

describe("claudeRenderer — tool_called", () => {
  it("Bash → 'Bash(command)'", () => {
    const out = claudeRenderer(evt("tool_called", {
      tool: "Bash",
      input: { command: "ls -la" },
    }), {});
    expect(out).toBe(`Bash(ls -la)`);
  });

  it("Edit → 'Edit(file_path)'", () => {
    const out = claudeRenderer(evt("tool_called", {
      tool: "Edit",
      input: { file_path: "/x/y.ts" },
    }), {});
    expect(out).toBe(`Edit(/x/y.ts)`);
  });

  it("Read → 'Read(file_path)'", () => {
    const out = claudeRenderer(evt("tool_called", {
      tool: "Read",
      input: { file_path: "/x/y.ts" },
    }), {});
    expect(out).toBe(`Read(/x/y.ts)`);
  });

  it("Grep → 'Grep(pattern)'", () => {
    const out = claudeRenderer(evt("tool_called", {
      tool: "Grep",
      input: { pattern: "TODO" },
    }), {});
    expect(out).toBe(`Grep(TODO)`);
  });

  it("Task → 'Task[type](desc)'", () => {
    const out = claudeRenderer(evt("tool_called", {
      tool: "Task",
      input: { description: "explore stuff", subagent_type: "Explore" },
    }), {});
    expect(out).toBe(`Task[Explore](explore stuff)`);
  });
});
