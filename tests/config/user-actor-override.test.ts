import { describe, it, expect } from "bun:test";
import type { EngramConfig } from "../../src/config";
import { claudeIngestor } from "../../src/connectors/claude/normalize";

const MINIMAL_LINE = JSON.stringify({
  type: "user",
  timestamp: "2026-01-01T00:00:00Z",
  sessionId: "sess-1",
  cwd: "/tmp/test",
  message: { content: "hello" },
});

describe("user_actor override", () => {
  it("EngramConfig accepts custom user_actor field", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      user_actor: "alice",
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    };
    expect(cfg.user_actor).toBe("alice");
  });

  it("claudeIngestor uses ctx.userActor in emitted event subjects", () => {
    const events = claudeIngestor.normalize(MINIMAL_LINE, { userActor: "alice" });
    expect(events.length).toBeGreaterThan(0);
    const actor = events[0]!.subjects.find(
      (s) => s.kind === "person" && s.role === "actor",
    );
    expect(actor?.id).toBe("alice");
  });

  it("claudeIngestor defaults to 'user' when userActor is not set", () => {
    const events = claudeIngestor.normalize(MINIMAL_LINE, {});
    const actor = events[0]!.subjects.find(
      (s) => s.kind === "person" && s.role === "actor",
    );
    expect(actor?.id).toBe("user");
  });

  it("claudeIngestor defaults to 'user' when ctx is undefined", () => {
    const events = claudeIngestor.normalize(MINIMAL_LINE, undefined);
    const actor = events[0]!.subjects.find(
      (s) => s.kind === "person" && s.role === "actor",
    );
    expect(actor?.id).toBe("user");
  });
});
