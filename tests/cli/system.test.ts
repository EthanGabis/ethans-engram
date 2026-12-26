// Tests for src/cli/commands/system.ts
//
// Verifies the secret-safe invariants of renderSystem:
//   - No ical_url value in output
//   - No raw phone number in output

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db";
import { renderSystem } from "../../src/cli/commands/system";
import { resetConfigCache } from "../../src/config";

// ─── Test infra helpers ────────────────────────────────────────────────────────

const scratchDirs: string[] = [];

function makeScratch(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-system-test-"));
  scratchDirs.push(d);
  return d;
}

function makeMinimalConfig(
  scratch: string,
  overrides: Record<string, unknown> = {},
): string {
  const cfgDir = join(scratch, ".engram");
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "config.json");
  const base: Record<string, unknown> = {
    user: {
      timezone: "UTC",
      primary: {
        email: "alice@example.com",
        name: "Alice",
        phone: "+15551234567",
      },
    },
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {
      calendar: { ical_url: "https://calendar.example.com/secret.ics" },
    },
    ...overrides,
  };
  writeFileSync(cfgPath, JSON.stringify(base));
  return cfgPath;
}

function makeSandboxDb(scratch: string): ReturnType<typeof openDb> {
  const dbDir = join(scratch, ".engram");
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, "engram.db");
  return openDb(dbPath);
}

let prevEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  prevEnv = {
    ENGRAM_CONFIG: process.env.ENGRAM_CONFIG,
    ENGRAM_DB: process.env.ENGRAM_DB,
    ENGRAM_LOCKFILE: process.env.ENGRAM_LOCKFILE,
    ENGRAM_GMAIL_CREDS: process.env.ENGRAM_GMAIL_CREDS,
    ENGRAM_CALENDAR_CREDS: process.env.ENGRAM_CALENDAR_CREDS,
  };
});

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
});

// ─── renderSystem: secret-safe invariants ──────────────────────────────────────

describe("renderSystem — secret masking", () => {
  it("does NOT include the ical_url value in output", () => {
    const scratch = makeScratch();
    const cfgPath = makeMinimalConfig(scratch);
    const db = makeSandboxDb(scratch);

    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_LOCKFILE = join(scratch, "daemon.lock");
    resetConfigCache();

    let output = "";
    try {
      output = renderSystem(db);
    } finally {
      db.close();
    }

    expect(output).not.toContain("https://calendar.example.com/secret.ics");
    expect(output).not.toContain("secret.ics");
    // It should say "set ✓" instead
    expect(output).toContain("set ✓");
  });

  it("does NOT include the raw phone number in output", () => {
    const scratch = makeScratch();
    const cfgPath = makeMinimalConfig(scratch);
    const db = makeSandboxDb(scratch);

    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_LOCKFILE = join(scratch, "daemon.lock");
    resetConfigCache();

    let output = "";
    try {
      output = renderSystem(db);
    } finally {
      db.close();
    }

    expect(output).not.toContain("+15551234567");
    expect(output).not.toContain("15551234567");
  });

  it("does NOT include filter_rules, filter_dismissed, or meta in output", () => {
    const scratch = makeScratch();
    const cfgPath = makeMinimalConfig(scratch, {
      filter_rules: [{ source: "gmail", match: { kind: "sender_email", value: "spam@evil.com" }, added_ts: 0 }],
      filter_dismissed: [{ source: "gmail", conversation_key: "dismissed@x.com", dismissed_ts: 0 }],
      meta: { connected_migration_v1: 1234567890 },
    });
    const db = makeSandboxDb(scratch);

    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_LOCKFILE = join(scratch, "daemon.lock");
    resetConfigCache();

    let output = "";
    try {
      output = renderSystem(db);
    } finally {
      db.close();
    }

    expect(output).not.toContain("filter_rules");
    expect(output).not.toContain("filter_dismissed");
    expect(output).not.toContain("spam@evil.com");
    expect(output).not.toContain("dismissed@x.com");
    expect(output).not.toContain("connected_migration_v1");
  });

  it("shows expected safe fields: user name, email, timezone, model", () => {
    const scratch = makeScratch();
    const cfgPath = makeMinimalConfig(scratch);
    const db = makeSandboxDb(scratch);

    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_LOCKFILE = join(scratch, "daemon.lock");
    resetConfigCache();

    let output = "";
    try {
      output = renderSystem(db);
    } finally {
      db.close();
    }

    // Safe fields that SHOULD appear
    expect(output).toContain("Alice");
    expect(output).toContain("alice@example.com");
    expect(output).toContain("UTC");
    expect(output).toContain("qwen3:8b");
  });
});
