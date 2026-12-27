import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../../src/db";
import { resetConfigCache } from "../../src/config";
import { renderUserMarkdown, loadUserMarkdown } from "../../src/identity";
import type { UserIdentity } from "../../src/types";

const BASE_EMAIL = "p.marlowe@example.com";
const BASE_NAME = "Paul Marlowe";

function makeIdentity(overrides: Partial<UserIdentity> = {}): UserIdentity {
  return {
    primary: { email: BASE_EMAIL, name: BASE_NAME },
    aliases: [],
    ...overrides,
  };
}

describe("renderUserMarkdown", () => {
  it("renders header, name, and primary email", () => {
    const result = renderUserMarkdown(makeIdentity());
    expect(result).toContain(`# Journal-keeper: **${BASE_NAME}**`);
    expect(result).toContain(`${BASE_EMAIL}  (primary)`);
    expect(result).toContain("Email addresses:");
  });

  it("lists 3 email aliases under primary", () => {
    const id = makeIdentity({
      aliases: [
        { kind: "email", value: "a1@example.com", source: "note", ts: 1 },
        { kind: "email", value: "a2@example.com", source: "note", ts: 2 },
        { kind: "email", value: "a3@example.com", source: "note", ts: 3 },
      ],
    });
    const result = renderUserMarkdown(id);
    expect(result).toContain("- a1@example.com");
    expect(result).toContain("- a2@example.com");
    expect(result).toContain("- a3@example.com");
  });

  it("mixed aliases: only email-kind aliases appear in email list", () => {
    const id = makeIdentity({
      aliases: [
        { kind: "email", value: "work@example.com", source: "note", ts: 1 },
        { kind: "email", value: "personal@gmail.com", source: "note", ts: 2 },
        { kind: "name", value: "VK", source: "note", ts: 3 },
      ],
    });
    const result = renderUserMarkdown(id);
    expect(result).toContain("- work@example.com");
    expect(result).toContain("- personal@gmail.com");
    expect(result).not.toContain("- VK");
  });

  it("no name: renders primary email in bold in header", () => {
    const id = makeIdentity({ primary: { email: BASE_EMAIL } });
    const result = renderUserMarkdown(id);
    expect(result).toContain(`# Journal-keeper: **${BASE_EMAIL}**`);
    expect(result).toContain("Email addresses:");
  });

  it("does NOT include voice-substitution instruction", () => {
    const result = renderUserMarkdown(makeIdentity());
    expect(result).not.toMatch(/= "you"/);
    expect(result).not.toMatch(/You are \*\*/);
    expect(result).not.toMatch(/^# You$/m);
  });
});

describe("loadUserMarkdown", () => {
  let tmpDir: string;
  let origConfigEnv: string | undefined;
  let origHomeEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-md-test-${Date.now()}`);
    mkdirSync(join(tmpDir, ".engram"), { recursive: true });
    origConfigEnv = process.env.ENGRAM_CONFIG;
    origHomeEnv = process.env.ENGRAM_HOME;
    process.env.ENGRAM_HOME = tmpDir;
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origConfigEnv === undefined) {
      delete process.env.ENGRAM_CONFIG;
    } else {
      process.env.ENGRAM_CONFIG = origConfigEnv;
    }
    if (origHomeEnv === undefined) {
      delete process.env.ENGRAM_HOME;
    } else {
      process.env.ENGRAM_HOME = origHomeEnv;
    }
  });

  it("override file present → returns file content verbatim", () => {
    const overridePath = join(tmpDir, ".engram", "user.md");
    const customContent = "# Custom Profile\nThis is my custom identity.";
    writeFileSync(overridePath, customContent);

    const db = openDb(":memory:");
    const result = loadUserMarkdown(db);
    expect(result).toBe(customContent);
  });

  it("whitespace-only override file falls through to auto-render or null", () => {
    const overridePath = join(tmpDir, ".engram", "user.md");
    writeFileSync(overridePath, "   \n\t  ");

    // No config primary → null
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    process.env.ENGRAM_CONFIG = cfgPath;
    resetConfigCache();

    const db = openDb(":memory:");
    const result = loadUserMarkdown(db);
    expect(result).toBeNull();
  });

  it("no override + no identity → returns null", () => {
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    process.env.ENGRAM_CONFIG = cfgPath;
    resetConfigCache();

    const db = openDb(":memory:");
    const result = loadUserMarkdown(db);
    expect(result).toBeNull();
  });
});
