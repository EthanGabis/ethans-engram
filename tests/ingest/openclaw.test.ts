// Tests for the OpenClaw ingestor + adapter.
// Strategy: drive the ingestor directly with fixture JSONL files, then shell
// out to the adapter for end-to-end coverage (missing dir, timestamp window,
// multi-agent walk).

import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSessionFile,
  parseSessionText,
  normalizeContent,
  buildSubjects,
  normalize,
  type OpenClawEntry,
} from "../../src/connectors/openclaw/normalize";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "openclaw");
const AGENTS = join(FIXTURES, "agents");
const ADAPTER = join(import.meta.dir, "..", "..", "src", "connectors", "openclaw", "adapter.ts");

function loadSessionMetaMap(
  agentDir: string,
): Record<string, { provider?: string; chatType?: string; room?: string }> {
  const metaPath = join(agentDir, "sessions", "sessions.json");
  const raw = readFileSync(metaPath, "utf-8");
  const parsed = JSON.parse(raw) as Record<string, any>;
  const bySessionId: Record<string, { provider?: string; chatType?: string; room?: string }> = {};
  for (const [key, v] of Object.entries(parsed)) {
    const sid: string = v.sessionId;
    const parts = key.split(":");
    const provider = v.origin?.provider ?? v.lastChannel;
    const chatType = v.chatType ?? v.origin?.chatType;
    const room =
      parts.length >= 5 && ["group", "room", "channel"].includes(chatType)
        ? parts.slice(4).join(":")
        : undefined;
    bySessionId[sid] = { provider, chatType, room };
  }
  return bySessionId;
}

describe("parseSessionFile", () => {
  test("returns sessionId from header row and all non-header entries", () => {
    const path = join(AGENTS, "main", "sessions", "happy-path-session.jsonl");
    const out = parseSessionFile(path);
    expect(out.sessionId).toBe("happy-path-session");
    // 6 message entries (3 user + 3 assistant); header row is stripped
    expect(out.entries.length).toBe(6);
    for (const e of out.entries) {
      expect(e.type).toBe("message");
    }
  });

  test("tolerates malformed JSONL lines (drops + logs to stderr)", () => {
    const path = join(AGENTS, "main", "sessions", "content-variants-session.jsonl");
    const out = parseSessionFile(path);
    // Should not throw. Entries = everything that parsed + wasn't a header.
    expect(out.sessionId).toBe("content-variants-session");
    expect(out.entries.length).toBeGreaterThan(0);
  });

  test("returns null sessionId when no header row", () => {
    const out = parseSessionText(
      `{"type":"message","id":"x","timestamp":"2026-04-01T10:00:01.000Z","message":{"role":"user","content":"hi"}}`,
    );
    expect(out.sessionId).toBeNull();
    expect(out.entries.length).toBe(1);
  });
});

describe("normalizeContent", () => {
  test("string content passes through as-is", () => {
    const entry: OpenClawEntry = {
      type: "message",
      message: { role: "user", content: "legacy string content" },
    };
    expect(normalizeContent(entry)).toBe("legacy string content");
  });

  test("block-array content joins text blocks with \\n\\n, skips tool + thinking", () => {
    const entry: OpenClawEntry = {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "internal" },
          { type: "text", text: "first block" },
          { type: "toolCall", id: "tc1", name: "search" },
          { type: "text", text: "second block" },
        ],
      },
    };
    expect(normalizeContent(entry)).toBe("first block\n\nsecond block");
  });

  test("empty array content yields empty string", () => {
    const entry: OpenClawEntry = {
      type: "message",
      message: { role: "assistant", content: [] },
    };
    expect(normalizeContent(entry)).toBe("");
  });

  test("content with only tool_use blocks yields empty string", () => {
    const entry: OpenClawEntry = {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "search" }],
      },
    };
    expect(normalizeContent(entry)).toBe("");
  });

  test("missing content field yields empty string", () => {
    const entry: OpenClawEntry = { type: "message", message: { role: "user" } };
    expect(normalizeContent(entry)).toBe("");
  });
});

describe("buildSubjects", () => {
  const entry: OpenClawEntry = {
    type: "message",
    message: { role: "user", content: "hi" },
  };

  test("always includes thread (sessionId) and person (userActor)", () => {
    const subs = buildSubjects(entry, { sessionId: "sess-1", agentId: "main" }, "ethan");
    const kinds = subs.map((s) => `${s.kind}:${s.id}:${s.role}`);
    expect(kinds).toContain("thread:sess-1:container");
    expect(kinds).toContain("person:ethan:actor");
  });

  test("skips workspace when agentId === 'main'", () => {
    const subs = buildSubjects(entry, { sessionId: "s", agentId: "main" }, "ethan");
    expect(subs.find((s) => s.kind === "workspace")).toBeUndefined();
  });

  test("includes workspace when agentId !== 'main'", () => {
    const subs = buildSubjects(entry, { sessionId: "s", agentId: "assistant" }, "ethan");
    const ws = subs.find((s) => s.kind === "workspace");
    expect(ws).toBeDefined();
    expect(ws!.id).toBe("assistant");
    expect(ws!.role).toBe("container");
  });

  test("includes channel when meta.provider is set", () => {
    const subs = buildSubjects(
      entry,
      { sessionId: "s", agentId: "main", meta: { provider: "discord", chatType: "direct" } },
      "ethan",
    );
    const ch = subs.find((s) => s.kind === "channel");
    expect(ch).toBeDefined();
    expect(ch!.id).toBe("discord");
    // SubjectRole union doesn't include "source"; using "participant" as the
    // closest legal value. See src/ingest/openclaw.ts buildSubjects note.
    expect(ch!.role).toBe("participant");
  });

  test("skips channel when provider absent", () => {
    const subs = buildSubjects(entry, { sessionId: "s", agentId: "main" }, "ethan");
    expect(subs.find((s) => s.kind === "channel")).toBeUndefined();
  });

  test("includes room only when chatType is group/room/channel", () => {
    const group = buildSubjects(
      entry,
      {
        sessionId: "s",
        agentId: "main",
        meta: { provider: "discord", chatType: "group", room: "room-123" },
      },
      "ethan",
    );
    expect(group.find((s) => s.kind === "room")?.id).toBe("room-123");

    const direct = buildSubjects(
      entry,
      {
        sessionId: "s",
        agentId: "main",
        meta: { provider: "discord", chatType: "direct", room: "should-not-appear" },
      },
      "ethan",
    );
    expect(direct.find((s) => s.kind === "room")).toBeUndefined();
  });

  test("assistant entries with model include agent:actor subject", () => {
    const assistantEntry: OpenClawEntry = {
      type: "message",
      message: { role: "assistant", content: "", model: "gpt-5.4" },
    };
    const subs = buildSubjects(
      assistantEntry,
      { sessionId: "s", agentId: "main" },
      "ethan",
    );
    const agent = subs.find((s) => s.kind === "agent");
    expect(agent).toBeDefined();
    expect(agent!.id).toBe("gpt-5.4");
    expect(agent!.role).toBe("actor");
  });

  test("user entries do NOT include an agent subject", () => {
    const subs = buildSubjects(entry, { sessionId: "s", agentId: "main" }, "ethan");
    expect(subs.find((s) => s.kind === "agent")).toBeUndefined();
  });
});

describe("normalize — happy path", () => {
  test("3 user + 3 assistant entries emit 6 events in timestamp order", () => {
    const path = join(AGENTS, "main", "sessions", "happy-path-session.jsonl");
    const parsed = parseSessionFile(path);
    const meta = loadSessionMetaMap(join(AGENTS, "main"));
    const events = normalize(parsed.entries, {
      sessionId: parsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
      sessionMeta: meta["happy-path-session"],
      sourcePath: path,
    });
    expect(events.length).toBe(6);
    // Timestamps strictly ascending
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.ts).toBeGreaterThanOrEqual(events[i - 1]!.ts);
    }
    // Alternating user / assistant roles
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "user_said",
      "agent_said",
      "user_said",
      "agent_said",
      "user_said",
      "agent_said",
    ]);
    // source is "openclaw" on every event
    for (const e of events) {
      expect(e.source).toBe("openclaw");
    }
  });
});

describe("normalize — content variants + skip rules", () => {
  test("skips compactionSummary role, compaction/custom/branch_summary types, toolResult", () => {
    const path = join(AGENTS, "main", "sessions", "content-variants-session.jsonl");
    const parsed = parseSessionFile(path);
    const meta = loadSessionMetaMap(join(AGENTS, "main"));
    const events = normalize(parsed.entries, {
      sessionId: parsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
      sessionMeta: meta["content-variants-session"],
      sourcePath: path,
    });
    // Valid emitted events: v1 (user string), v2 (assistant with text blocks), v9 (user)
    // Skipped: v3 compactionSummary, v4 compaction, v5 custom, v6 branch_summary,
    //          v7 tool-only assistant (empty text), v8 toolResult, malformed line
    expect(events.length).toBe(3);
    expect(events[0]!.type).toBe("user_said");
    expect(events[0]!.payload.text).toBe("legacy string content");
    expect(events[1]!.type).toBe("agent_said");
    expect(events[1]!.payload.text).toBe("first block\n\nsecond block");
    expect(events[2]!.type).toBe("user_said");
    expect(events[2]!.payload.text).toBe("ok");
  });

  test("voice-transcribed content passes through identically (no special handling)", () => {
    // OpenClaw voice transcription ends up as string content on a user message.
    // We just verify the pass-through behavior.
    const entry: OpenClawEntry = {
      type: "message",
      timestamp: "2026-04-01T10:00:00.000Z",
      message: { role: "user", content: "this was dictated aloud" },
    };
    const events = normalize([entry], {
      sessionId: "s",
      agentId: "main",
      userActor: "ethan",
    });
    expect(events.length).toBe(1);
    expect(events[0]!.payload.text).toBe("this was dictated aloud");
  });
});

describe("normalize — subjects derivation", () => {
  test("assistant event with model includes agent subject", () => {
    const path = join(AGENTS, "main", "sessions", "happy-path-session.jsonl");
    const parsed = parseSessionFile(path);
    const meta = loadSessionMetaMap(join(AGENTS, "main"));
    const events = normalize(parsed.entries, {
      sessionId: parsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
      sessionMeta: meta["happy-path-session"],
    });
    const assistant = events.find((e) => e.type === "agent_said")!;
    const agent = assistant.subjects.find((s) => s.kind === "agent");
    expect(agent?.id).toBe("gpt-5.4");
  });

  test("direct chat: no room subject; group chat: room subject present", () => {
    const directPath = join(AGENTS, "main", "sessions", "happy-path-session.jsonl");
    const groupPath = join(AGENTS, "main", "sessions", "group-session.jsonl");
    const meta = loadSessionMetaMap(join(AGENTS, "main"));

    const directParsed = parseSessionFile(directPath);
    const directEvents = normalize(directParsed.entries, {
      sessionId: directParsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
      sessionMeta: meta["happy-path-session"],
    });
    for (const e of directEvents) {
      expect(e.subjects.find((s) => s.kind === "room")).toBeUndefined();
    }

    const groupParsed = parseSessionFile(groupPath);
    const groupEvents = normalize(groupParsed.entries, {
      sessionId: groupParsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
      sessionMeta: meta["group-session"],
    });
    for (const e of groupEvents) {
      const room = e.subjects.find((s) => s.kind === "room");
      expect(room).toBeDefined();
      expect(room!.id).toBe("1484900781865041973");
    }
  });

  test("agentId === 'main' omits workspace subject", () => {
    const path = join(AGENTS, "main", "sessions", "happy-path-session.jsonl");
    const parsed = parseSessionFile(path);
    const events = normalize(parsed.entries, {
      sessionId: parsed.sessionId!,
      agentId: "main",
      userActor: "ethan",
    });
    for (const e of events) {
      expect(e.subjects.find((s) => s.kind === "workspace")).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Adapter-level (end-to-end via subprocess)
// ---------------------------------------------------------------------------

describe("adapter — multi-agent walk", () => {
  test("walks all agents/*/sessions/*.jsonl and emits from each", async () => {
    const proc = Bun.spawn(["bun", ADAPTER], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ENGRAM_OPENCLAW_PATH: AGENTS, ENGRAM_CONFIG: "/nonexistent/config.json" },
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exit).toBe(0);

    const lines = stdout.trim().split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);

    const events = lines.map((l) => JSON.parse(l));

    const sessionIds = new Set(
      events.map((e) => {
        const thread = (e.subjects as Array<any>).find((s) => s.kind === "thread");
        return thread?.id;
      }),
    );
    // main/: happy-path, content-variants, group → 3 sessions
    // assistant/: assistant-agent-session → 1 session
    expect(sessionIds.size).toBeGreaterThanOrEqual(4);
    expect(sessionIds.has("assistant-agent-session")).toBe(true);
    expect(sessionIds.has("happy-path-session")).toBe(true);

    // Events from the assistant agent include a workspace subject with id "assistant"
    const saEvents = events.filter(
      (e) =>
        (e.subjects as Array<any>).find((s) => s.kind === "thread")?.id ===
        "assistant-agent-session",
    );
    expect(saEvents.length).toBeGreaterThan(0);
    for (const e of saEvents) {
      const ws = (e.subjects as Array<any>).find((s) => s.kind === "workspace");
      expect(ws?.id).toBe("assistant");
    }

    void stderr; // suppress unused var lint
  });
});

describe("adapter — timestamp range filter", () => {
  test("--since-ts / --until-ts narrow the emitted window", async () => {
    // happy-path-session ranges 10:00:01 → 10:00:06 UTC on 2026-04-01
    // Unix seconds: 1775037601 → 1775037606
    const sinceTs = 1775037603; // drop first two
    const untilTs = 1775037605; // drop last one
    const proc = Bun.spawn(
      ["bun", ADAPTER, "--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ENGRAM_OPENCLAW_PATH: AGENTS, ENGRAM_CONFIG: "/nonexistent/config.json" },
      },
    );
    const [stdout, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exit).toBe(0);
    const events = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (const e of events) {
      expect(e.ts).toBeGreaterThanOrEqual(sinceTs);
      expect(e.ts).toBeLessThanOrEqual(untilTs);
    }
  });

  test("invalid --since-ts exits 1", async () => {
    const proc = Bun.spawn(
      ["bun", ADAPTER, "--since-ts", "not-a-number"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
  });
});

describe("adapter — graceful missing/empty tree", () => {
  test("missing directory exits 0 with zero events", async () => {
    const proc = Bun.spawn(["bun", ADAPTER], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ENGRAM_OPENCLAW_PATH: "/tmp/nonexistent-engram-openclaw-xyz" },
    });
    const [stdout, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exit).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("empty agents tree exits 0 with zero events", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "openclaw-empty-"));
    // Empty directory — no subdirs.
    const proc = Bun.spawn(["bun", ADAPTER], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ENGRAM_OPENCLAW_PATH: tmp },
    });
    const [stdout, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exit).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("missing sessions.json → events still emit with core subjects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "openclaw-no-meta-"));
    const agentDir = join(tmp, "lonely-agent", "sessions");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "some-session.jsonl"),
      [
        `{"type":"session","version":3,"id":"some-session","timestamp":"2026-04-01T10:00:00.000Z"}`,
        `{"type":"message","id":"u1","timestamp":"2026-04-01T10:00:01.000Z","message":{"role":"user","content":"hi"}}`,
        `{"type":"message","id":"a1","timestamp":"2026-04-01T10:00:02.000Z","message":{"role":"assistant","provider":"openai","model":"gpt-5.4","content":[{"type":"text","text":"hi back"}]}}`,
      ].join("\n"),
    );
    const proc = Bun.spawn(["bun", ADAPTER], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ENGRAM_OPENCLAW_PATH: tmp, ENGRAM_CONFIG: "/nonexistent/config.json" },
    });
    const [stdout, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exit).toBe(0);
    const events = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(events.length).toBe(2);
    for (const e of events) {
      expect(e.subjects.find((s: any) => s.kind === "thread")?.id).toBe("some-session");
      expect(e.subjects.find((s: any) => s.kind === "person")?.id).toBe("user");
      // No provider-derived channel because sessions.json is absent
      expect(e.subjects.find((s: any) => s.kind === "channel")).toBeUndefined();
    }
  });
});
