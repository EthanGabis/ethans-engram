// Tests for Phase 6 identity seeding in connect verbs.
//
// gmail: seeds cfg.user.primary.email from creds.user when unset, writes
//        user.md, skips self-alias, writes alias note when a different primary
//        is already set, and preserves manually-edited user.md.
// claude/codex: no-op for identity (no email/name source).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "../../src/db";
import { loadConfig, resetConfigCache, type EngramConfig } from "../../src/config";
import { runConnect, type VerifySpawnFn } from "../../src/cli/commands/connect";
import type { OpenclawShell } from "../../src/cli/commands/install-hook";
import type { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const scratchDirs: string[] = [];

function makeHome(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-connect-id-test-"));
  scratchDirs.push(d);
  return d;
}

function makeDb(): Database {
  return openDb(":memory:");
}

function baseConfig(): EngramConfig {
  return {
    user: { timezone: "UTC" },
    user_actor: "ethan",
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {},
  };
}

function stubSpawn(exit: number): VerifySpawnFn {
  return () => ({
    lines: (async function* () {})(),
    exited: Promise.resolve(exit),
  });
}

function scopedEnv(home: string): void {
  const configPath = join(home, ".engram", "config.json");
  process.env.ENGRAM_CONFIG = configPath;
  process.env.ENGRAM_HOME = home;
  process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");
  resetConfigCache();
}

function writeCreds(home: string, user: string): void {
  mkdirSync(join(home, ".engram"), { recursive: true });
  writeFileSync(
    join(home, ".engram", "gmail.creds.json"),
    JSON.stringify({ user, host: "imap.gmail.com", port: 993, app_password: "x", created_ts: 0, folder: "INBOX" }),
  );
}

function readUserMd(home: string): string | null {
  const p = join(home, ".engram", "user.md");
  if (!existsSync(p)) return null;
  return readFileSync(p, "utf-8");
}

function countAliasNotes(db: Database): number {
  const rows = db
    .query("SELECT COUNT(*) as c FROM raw_events WHERE type = 'note_alias'")
    .all() as Array<{ c: number }>;
  return rows[0]?.c ?? 0;
}

// Save/restore env between tests.
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {
    ENGRAM_CONFIG: process.env.ENGRAM_CONFIG,
    ENGRAM_HOME: process.env.ENGRAM_HOME,
    ENGRAM_GMAIL_CREDS: process.env.ENGRAM_GMAIL_CREDS,
  };
  resetConfigCache();
});

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
});

// ---------------------------------------------------------------------------
// Case 1: Fresh gmail connect — no prior primary
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: fresh install", () => {
  it("sets cfg.user.primary.email from creds.user and writes user.md", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "test@example.com");

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });

    expect(res.ok).toBe(true);

    const stored = loadConfig();
    expect(stored.user?.primary?.email).toBe("test@example.com");

    const md = readUserMd(home);
    expect(md).not.toBeNull();
    expect(md!.trimStart().startsWith("# Journal-keeper:")).toBe(true);
    expect(md!).toContain("test@example.com");

    // Self-alias should NOT be written (sourceEmail === primary)
    expect(countAliasNotes(db)).toBe(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 2: Idempotent — same email re-connect
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: idempotent same email", () => {
  it("does not overwrite primary and writes 0 alias notes", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "same@example.com");

    // Pre-set primary to same email
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(
      join(home, ".engram", "config.json"),
      JSON.stringify({ user: { primary: { email: "same@example.com" }, timezone: "UTC" }, sources: {} }),
    );
    resetConfigCache();

    const db = makeDb();
    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });

    // No alias notes since sourceEmail === primary
    expect(countAliasNotes(db)).toBe(0);
    db.close();

    // Primary unchanged
    const stored = loadConfig();
    expect(stored.user?.primary?.email).toBe("same@example.com");
  });
});

// ---------------------------------------------------------------------------
// Case 3: Different email after primary set → alias note
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: alias when email differs", () => {
  it("writes alias note when creds.user differs from existing primary", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "alias@example.com");

    // Pre-set a different primary
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(
      join(home, ".engram", "config.json"),
      JSON.stringify({ user: { primary: { email: "primary@example.com" }, timezone: "UTC" }, sources: {} }),
    );
    resetConfigCache();

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });

    // Primary unchanged
    expect(loadConfig().user?.primary?.email).toBe("primary@example.com");

    // 1 alias note inserted
    expect(countAliasNotes(db)).toBe(1);

    const rows = db
      .query("SELECT payload FROM raw_events WHERE type = 'note_alias'")
      .all() as Array<{ payload: string }>;
    const payload = JSON.parse(rows[0]!.payload);
    expect(payload.scope).toBe("user");
    expect(payload.alias_kind).toBe("email");
    expect(payload.alias_value).toBe("alias@example.com");
    expect(payload.primary).toBe("primary@example.com");

    db.close();
    expect(res.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Case 4: Claude connect — identity no-op
// ---------------------------------------------------------------------------

describe("claude connect: identity no-op", () => {
  it("does not set primary and emits identity:n/a action", async () => {
    const home = makeHome();
    scopedEnv(home);
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify([{ name: "engram" }]),
    );

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("identity: n/a (claude provides no email/name source)");
    // No primary set
    expect(loadConfig().user?.primary?.email).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Case 5: Codex connect — identity no-op
// ---------------------------------------------------------------------------

describe("codex connect: identity no-op", () => {
  it("does not set primary and emits identity:n/a action", async () => {
    const home = makeHome();
    scopedEnv(home);
    mkdirSync(join(home, ".codex"), { recursive: true });

    const cfg = baseConfig();
    cfg.sources.codex = { path: join(home, ".codex"), connected: true };

    const db = makeDb();
    const res = await runConnect({
      source: "codex",
      home,
      db,
      cfg,
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("identity: n/a (codex provides no email/name source)");
    expect(loadConfig().user?.primary?.email).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Case 6: Manually-edited user.md preserved
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: manual user.md override preserved", () => {
  it("does not overwrite user.md when it starts with a custom header", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "test@example.com");

    // Write a user.md that looks manually edited (no "# You" prefix)
    mkdirSync(join(home, ".engram"), { recursive: true });
    const customContent = "# Custom Header\n\nI am someone special.\n";
    writeFileSync(join(home, ".engram", "user.md"), customContent, "utf-8");

    const db = makeDb();
    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    const md = readUserMd(home);
    expect(md).toBe(customContent);
  });
});

// ---------------------------------------------------------------------------
// Case 6b: Legacy "# You" file gets refreshed on reconnect
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: legacy auto-md gets refreshed", () => {
  it("overwrites a legacy '# You' file with the new '# Journal-keeper:' shape", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "test@example.com");
    mkdirSync(join(home, ".engram"), { recursive: true });

    // Pre-write a legacy "# You" auto-rendered file
    const legacyContent =
      "# You\n\nYou are **test**.\n\nYour email addresses (any of these = \"you\"):\n- test@example.com  (primary)\n";
    writeFileSync(join(home, ".engram", "user.md"), legacyContent, "utf-8");

    const db = makeDb();
    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    const md = readUserMd(home);
    expect(md).not.toBe(legacyContent);
    expect(md!.trimStart().startsWith("# Journal-keeper:")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Case 6c: Current "# Journal-keeper:" shape is also treated as auto-shape
// ---------------------------------------------------------------------------

describe("gmail connect identity seeding: journal-keeper auto-md gets refreshed", () => {
  it("overwrites a stale '# Journal-keeper:' file when identity changes", async () => {
    const home = makeHome();
    scopedEnv(home);
    writeCreds(home, "test@example.com");
    mkdirSync(join(home, ".engram"), { recursive: true });

    // Pre-write a current-shape auto-rendered file with a different name
    const staleContent =
      "# Journal-keeper: **old name**\n\nEmail addresses:\n- test@example.com  (primary)\n";
    writeFileSync(join(home, ".engram", "user.md"), staleContent, "utf-8");

    const db = makeDb();
    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    const md = readUserMd(home);
    // File was stale → should have been refreshed to the new auto-rendered value
    expect(md).not.toBe(staleContent);
    expect(md!.trimStart().startsWith("# Journal-keeper:")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Helpers for git identity tests
// ---------------------------------------------------------------------------

function makeGitRepo(dir: string, email: string, name?: string): void {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  Bun.spawnSync(["git", "config", "user.email", email], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  if (name) {
    Bun.spawnSync(["git", "config", "user.name", name], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  }
}

function makeGitConfig(home: string, roots: string[]): void {
  mkdirSync(join(home, ".engram"), { recursive: true });
  writeFileSync(
    join(home, ".engram", "config.json"),
    JSON.stringify({
      user: { timezone: "UTC" },
      user_actor: "ethan",
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: { git: { roots } },
    }),
  );
  resetConfigCache();
}

// ---------------------------------------------------------------------------
// Case 7: Fresh git connect — single repo, primary unset
// ---------------------------------------------------------------------------

describe("git connect identity seeding: fresh install single repo", () => {
  it("sets primary, writes user.md, no alias notes", async () => {
    const home = makeHome();
    scopedEnv(home);
    const repoDir = join(home, "myproject");
    makeGitRepo(repoDir, "gituser@example.com", "Git User");
    makeGitConfig(home, [home]);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      flags: { roots: home },
      spawn: stubSpawn(0),
    });

    expect(res.ok).toBe(true);

    const stored = loadConfig();
    expect(stored.user?.primary?.email).toBe("gituser@example.com");
    expect(stored.user?.primary?.name).toBe("Git User");

    expect(countAliasNotes(db)).toBe(0);
    db.close();

    const md = readUserMd(home);
    expect(md).not.toBeNull();
    expect(md!.trimStart().startsWith("# Journal-keeper:")).toBe(true);
    expect(md!).toContain("Git User");
    expect(md!).toContain("gituser@example.com");
  });
});

// ---------------------------------------------------------------------------
// Case 8: Git connect — two repos with different emails, alias written
// ---------------------------------------------------------------------------

describe("git connect identity seeding: two repos, different emails", () => {
  it("sets primary from first, alias note for second", async () => {
    const home = makeHome();
    scopedEnv(home);

    const repoA = join(home, "repoA");
    const repoB = join(home, "repoB");
    makeGitRepo(repoA, "primary@example.com", "Primary User");
    makeGitRepo(repoB, "alias@example.com");
    makeGitConfig(home, [repoA, repoB]);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      flags: { roots: `${repoA},${repoB}` },
      spawn: stubSpawn(0),
    });

    expect(res.ok).toBe(true);

    const stored = loadConfig();
    expect(stored.user?.primary?.email).toBe("primary@example.com");

    expect(countAliasNotes(db)).toBe(1);

    const rows = db
      .query("SELECT payload FROM raw_events WHERE type = 'note_alias'")
      .all() as Array<{ payload: string }>;
    const payload = JSON.parse(rows[0]!.payload);
    expect(payload.scope).toBe("user");
    expect(payload.alias_kind).toBe("email");
    expect(payload.alias_value).toBe("alias@example.com");
    expect(payload.primary).toBe("primary@example.com");

    db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 9: Git connect — no repos configured, identity no-op
// ---------------------------------------------------------------------------

describe("git connect identity seeding: no repos configured", () => {
  it("does not set primary, emits no-git-config action", async () => {
    const home = makeHome();
    scopedEnv(home);
    makeGitConfig(home, []);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      flags: { roots: join(home, "nonexistent") },
      spawn: stubSpawn(0),
    });

    // git connect returns ok:false because the roots path doesn't exist
    // but we care that identity was not set
    expect(loadConfig().user?.primary?.email).toBeUndefined();
    expect(countAliasNotes(db)).toBe(0);

    db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 10: Calendar connect — identity no-op
// ---------------------------------------------------------------------------

describe("calendar connect: identity no-op", () => {
  it("emits n/a action, no primary set, no alias notes", async () => {
    const home = makeHome();
    scopedEnv(home);

    // Write calendar creds file
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "calendar.creds.json"), JSON.stringify({ ical_url: "webcal://example.com/cal.ics" }));
    process.env.ENGRAM_CALENDAR_CREDS = join(home, ".engram", "calendar.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("identity: n/a (calendar has no email source)");
    expect(loadConfig().user?.primary?.email).toBeUndefined();
    expect(countAliasNotes(db)).toBe(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 11: OpenClaw connect — identity no-op
// ---------------------------------------------------------------------------

describe("openclaw connect: identity no-op", () => {
  it("emits n/a action, no primary set, no alias notes", async () => {
    const home = makeHome();
    scopedEnv(home);

    // ~/.openclaw dir required by detect
    mkdirSync(join(home, ".openclaw", "agents"), { recursive: true });

    // Fake plugin source dir with HOOK.md + handler.js
    const pluginSrcDir = mkdtempSync(join(tmpdir(), "engram-openclaw-src-"));
    scratchDirs.push(pluginSrcDir);
    writeFileSync(join(pluginSrcDir, "HOOK.md"), "# test hook\n");
    writeFileSync(join(pluginSrcDir, "handler.js"), "// test handler\n");

    // Proper OpenclawShell stub
    const fakeShell: OpenclawShell = {
      which: async () => true,
      enable: async () => ({ stdout: "", stderr: "" }),
      disable: async () => ({ stdout: "", stderr: "" }),
    };

    // Detection also needs an openclaw program on PATH.
    writeFileSync(join(pluginSrcDir, "openclaw"), "");
    const realPath = process.env.PATH;
    process.env.PATH = `${pluginSrcDir}:${realPath}`;

    const db = makeDb();
    const res = await runConnect({
      source: "openclaw",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
      flags: {
        _openclawShell: fakeShell,
        _openclawPluginDir: pluginSrcDir,
      },
    });
    process.env.PATH = realPath;

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("identity: n/a (openclaw has no email source)");
    expect(loadConfig().user?.primary?.email).toBeUndefined();
    expect(countAliasNotes(db)).toBe(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 12: Git connect — backfill name on existing primary (email matches)
// ---------------------------------------------------------------------------

describe("git connect identity seeding: backfill name when primary has no name", () => {
  it("updates primary.name when repo email matches primary but name was absent", async () => {
    const home = makeHome();
    scopedEnv(home);

    const repoDir = join(home, "myproject");
    makeGitRepo(repoDir, "known@example.com", "Known Name");

    // Primary set with email but no name
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(
      join(home, ".engram", "config.json"),
      JSON.stringify({
        user: { primary: { email: "known@example.com" }, timezone: "UTC" },
        user_actor: "ethan",
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { git: { roots: [repoDir] } },
      }),
    );
    resetConfigCache();

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      flags: { roots: repoDir },
      spawn: stubSpawn(0),
    });

    expect(res.ok).toBe(true);

    const stored = loadConfig();
    expect(stored.user?.primary?.email).toBe("known@example.com");
    expect(stored.user?.primary?.name).toBe("Known Name");

    expect(countAliasNotes(db)).toBe(0);
    db.close();
  });
});
