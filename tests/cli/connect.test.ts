// Tests for `engram connect` dispatch + 6 per-source connectors.
//
// Every test uses a fresh tmp home dir + in-memory DB. The verify spawn is
// stubbed via ConnectOpts.spawn (mirrors the `_openclawShell` pattern). Config
// writes land in tmpHome/.engram/config.json via ENGRAM_CONFIG env override.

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
import { runConnect, runDisconnect, type VerifySpawnFn } from "../../src/cli/commands/connect";
import type { Database } from "bun:sqlite";
import type { OpenclawShell } from "../../src/cli/commands/install-hook";

// ---------------------------------------------------------------------------
// Scratch dirs + env overrides
// ---------------------------------------------------------------------------

const scratchDirs: string[] = [];

function makeHome(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-connect-test-"));
  scratchDirs.push(d);
  return d;
}

function makeDb(): Database {
  return openDb(":memory:");
}

/**
 * Config without default source paths. DEFAULT_CONFIG auto-fills claude/codex/
 * openclaw/git — that flips `status.configured` → true and short-circuits the
 * "hook install" branch into the idempotent "already connected" path. For
 * testing the full connect flow we need an empty slate.
 */
function baseConfig(): EngramConfig {
  return {
    user: { timezone: "UTC" },
    user_actor: "ethan",
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {},
  };
}

/**
 * Verify spawn that returns `exit` with zero NDJSON lines.
 */
function stubSpawn(exit: number): VerifySpawnFn {
  return () => ({
    lines: (async function* () {
      // no lines
    })(),
    exited: Promise.resolve(exit),
  });
}

// Hold original env so we can restore in afterEach.
let origEngramConfig: string | undefined;
let origGmailCreds: string | undefined;
let origCalCreds: string | undefined;

beforeEach(() => {
  origEngramConfig = process.env.ENGRAM_CONFIG;
  origGmailCreds = process.env.ENGRAM_GMAIL_CREDS;
  origCalCreds = process.env.ENGRAM_CALENDAR_CREDS;
  resetConfigCache();
});

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
  if (origEngramConfig === undefined) delete process.env.ENGRAM_CONFIG;
  else process.env.ENGRAM_CONFIG = origEngramConfig;
  if (origGmailCreds === undefined) delete process.env.ENGRAM_GMAIL_CREDS;
  else process.env.ENGRAM_GMAIL_CREDS = origGmailCreds;
  if (origCalCreds === undefined) delete process.env.ENGRAM_CALENDAR_CREDS;
  else process.env.ENGRAM_CALENDAR_CREDS = origCalCreds;
  resetConfigCache();
});

function scopedConfigPath(home: string): string {
  const p = join(home, ".engram", "config.json");
  process.env.ENGRAM_CONFIG = p;
  resetConfigCache();
  return p;
}

function readStoredConfig(home: string): Record<string, any> {
  const p = join(home, ".engram", "config.json");
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, "utf-8"));
}

function sentinelPath(home: string): string {
  return join(home, ".engram", ".onboarded");
}

// ---------------------------------------------------------------------------
// 1. Claude connect — plugin installed → success
// ---------------------------------------------------------------------------

describe("runConnect(claude)", () => {
  it("succeeds when ~/.claude exists and plugin is installed", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    // Signal plugin-installed via installed_plugins.json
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
    expect(res.source).toBe("claude");
    expect(res.actions).toContain("detected");
    expect(res.actions).toContain("hook: plugin-managed");
    expect(res.actions).toContain("patched config");
    expect(res.actions).toContain("verified adapter");

    const cfg = readStoredConfig(home);
    expect(cfg.sources?.claude?.path).toBe(join(home, ".claude", "projects"));
  });

  it("requires user action when plugin is not installed", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.requires_user_action).toBe(true);
    expect(res.message).toContain("/plugin install engram@engram");
    // No config write should have happened
    expect(readStoredConfig(home).sources?.claude).toBeUndefined();
  });

  it("settings-fallback flag installs hook via settings.json merge and succeeds", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions.some((a) => a.startsWith("installed hook:"))).toBe(true);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
    expect(readStoredConfig(home).sources?.claude?.path).toBeDefined();
  });

  it("fails cleanly when ~/.claude is absent", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.message).toContain("Claude Code not detected");
    expect(readStoredConfig(home).sources?.claude).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Codex — mirrors claude; no adapter verify
// ---------------------------------------------------------------------------

describe("runConnect(codex)", () => {
  it("requires user action when ~/.codex exists but config not set", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".codex"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "codex",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.requires_user_action).toBe(true);
    expect(res.message).toContain("In Codex");
  });

  it("treats existing cfg.sources.codex.connected as previously connected (idempotent)", async () => {
    const home = makeHome();
    scopedConfigPath(home);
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
    expect(res.actions).toContain("hook: already connected (config present)");
    expect(res.message).toContain("connected");
  });

  it("settings-fallback installs hook and skips adapter verify (plugin-only)", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".codex"), { recursive: true });

    // Stub spawn that WOULD fail — but codex must not call it.
    const spawnThatFailsIfCalled: VerifySpawnFn = () => {
      throw new Error("codex must not spawn verify adapter");
    };

    const db = makeDb();
    const res = await runConnect({
      source: "codex",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: spawnThatFailsIfCalled,
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("verified: plugin-only (no adapter yet)");
    expect(readStoredConfig(home).sources?.codex?.path).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 3. Openclaw
// ---------------------------------------------------------------------------

function makePluginSourceDir(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-connect-oc-src-"));
  scratchDirs.push(d);
  writeFileSync(join(d, "HOOK.md"), "# test\n");
  writeFileSync(join(d, "handler.js"), "// test\n");
  return d;
}

function fakeOpenclawShell(opts: { whichOk?: boolean } = {}): OpenclawShell {
  return {
    async which() {
      return opts.whichOk ?? true;
    },
    async enable() {
      return { stdout: "ok\n", stderr: "" };
    },
    async disable() {
      return { stdout: "ok\n", stderr: "" };
    },
  };
}

describe("runConnect(openclaw)", () => {
  it("fails when binary missing", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    // Clear PATH so detector sees no openclaw binary
    const origPath = process.env.PATH;
    process.env.PATH = "";

    const db = makeDb();
    try {
      const res = await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        spawn: stubSpawn(0),
      });
      expect(res.ok).toBe(false);
      expect(res.message).toContain("OpenClaw not fully installed");
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });

  it("installs hook, patches config, verifies adapter", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    // Add a fake openclaw binary to PATH for detectOpenclaw
    const binDir = join(home, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = binDir;

    const db = makeDb();
    try {
      const res = await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(0),
      });

      expect(res.ok).toBe(true);
      expect(res.actions).toContain("detected");
      expect(res.actions.some((a) => a.startsWith("installed hook:"))).toBe(true);
      expect(res.actions).toContain("patched config");
      expect(res.actions).toContain("verified adapter");

      expect(existsSync(join(home, ".openclaw", "hooks", "engram-snapshot", "HOOK.md"))).toBe(true);
      expect(readStoredConfig(home).sources?.openclaw?.path).toBe(
        join(home, ".openclaw", "agents"),
      );
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Gmail
// ---------------------------------------------------------------------------

describe("runConnect(gmail)", () => {
  it("fails with actionable error when creds missing", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.message).toContain("engram auth gmail");
  });

  it("succeeds when creds present and adapter verify passes", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "gmail.creds.json"), "{}");
    process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("verified adapter");
  });
});

// ---------------------------------------------------------------------------
// 5. Calendar (mirrors gmail)
// ---------------------------------------------------------------------------

describe("runConnect(calendar)", () => {
  it("fails when creds missing", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    process.env.ENGRAM_CALENDAR_CREDS = join(home, ".engram", "calendar.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.message).toContain("engram auth calendar");
  });

  it("succeeds when creds present and adapter verify passes", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "calendar.creds.json"), "{}");
    process.env.ENGRAM_CALENDAR_CREDS = join(home, ".engram", "calendar.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("verified adapter");
  });
});

// ---------------------------------------------------------------------------
// 6. Git subcommands
// ---------------------------------------------------------------------------

describe("runConnect(git)", () => {
  it("--discover returns JSON array without writing config", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    // Plant a fake repo at home/Desktop/Projects/foo/.git
    const repoDir = join(home, "Desktop", "Projects", "foo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { discover: true },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    const payload = JSON.parse(res.message);
    expect(Array.isArray(payload.discovery)).toBe(true);
    const allRepos = payload.discovery.flatMap((d: any) => d.repos);
    expect(allRepos).toContain(repoDir);

    expect(readStoredConfig(home).sources?.git?.roots).toBeUndefined();
  });

  it("--roots patches config and verifies", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const rootA = join(home, "projA");
    const rootB = join(home, "projB");
    mkdirSync(rootA);
    mkdirSync(rootB);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: `${rootA},${rootB}` },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("patched config");
    expect(res.actions).toContain("verified adapter");
    expect(readStoredConfig(home).sources?.git?.roots).toEqual([rootA, rootB]);
  });

  it("--roots with missing path fails cleanly without config write", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: "/nonexistent/path" },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.message).toContain("invalid roots");
    expect(readStoredConfig(home).sources?.git?.roots).toBeUndefined();
  });

  it("no flags prints help + exit 0", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.actions).toContain("help");
    expect(res.message).toContain("engram connect git");
    expect(res.message).toContain("--discover");
    expect(res.message).toContain("--roots");
  });
});

// ---------------------------------------------------------------------------
// 7. First-run sentinel
// ---------------------------------------------------------------------------

describe("first-run sentinel", () => {
  it("writes ~/.engram/.onboarded on first successful connect", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "gmail.creds.json"), "{}");
    process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");

    expect(existsSync(sentinelPath(home))).toBe(false);

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(existsSync(sentinelPath(home))).toBe(true);
    const parsed = JSON.parse(readFileSync(sentinelPath(home), "utf-8"));
    expect(typeof parsed.first_connected_at).toBe("number");
  });

  it("does not overwrite sentinel on subsequent connects", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "gmail.creds.json"), "{}");
    writeFileSync(join(home, ".engram", "calendar.creds.json"), "{}");
    process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");
    process.env.ENGRAM_CALENDAR_CREDS = join(home, ".engram", "calendar.creds.json");

    const db = makeDb();

    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    const firstContent = readFileSync(sentinelPath(home), "utf-8");

    // Sleep 1.1s so nowSeconds would differ if we overwrote
    await new Promise((r) => setTimeout(r, 1100));

    await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    const secondContent = readFileSync(sentinelPath(home), "utf-8");

    db.close();
    expect(firstContent).toBe(secondContent);
  });
});

// ---------------------------------------------------------------------------
// 8. Rollback on verify failure
// ---------------------------------------------------------------------------

describe("rollback on verify failure", () => {
  it("openclaw: verify fail → config removed AND hook uninstalled", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    const binDir = join(home, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = binDir;

    const db = makeDb();
    try {
      const res = await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(1), // non-zero exit → verify fails
      });

      expect(res.ok).toBe(false);
      expect(res.message).toContain("adapter verify failed");

      // Config should be rolled back
      expect(readStoredConfig(home).sources?.openclaw?.path).toBeUndefined();
      // Hook dir should be rolled back
      expect(existsSync(join(home, ".openclaw", "hooks", "engram-snapshot"))).toBe(false);
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });

  it("git: verify fail → roots removed", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    const rootA = join(home, "projA");
    mkdirSync(rootA);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(2),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.message).toContain("adapter verify failed");
    expect(readStoredConfig(home).sources?.git?.roots).toBeUndefined();
  });

  it("claude + settingsFallback: verify fail → config removed AND settings hook uninstalled", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: stubSpawn(1),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(readStoredConfig(home).sources?.claude).toBeUndefined();

    // Settings.json should have had the hook removed
    const settingsPath = join(home, ".claude", "settings.json");
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const sessionStart = parsed.hooks?.SessionStart ?? [];
      const hasEngram = sessionStart.some((entry: any) =>
        entry.hooks?.some((h: any) => (h.command ?? "").includes("engram snapshot")),
      );
      expect(hasEngram).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. CLI integration — --roots= form (equals sign)
// ---------------------------------------------------------------------------

describe("CLI dispatch: connect git --roots=<path> (equals-sign form)", () => {
  it("--roots=path parses correctly and patches config (not actions: ['help'])", async () => {
    const home = mkdtempSync(join(tmpdir(), "engram-roots-eq-test-"));
    const repo1 = join(home, "r1");
    const repo2 = join(home, "r2");
    mkdirSync(join(repo1, ".git"), { recursive: true });
    mkdirSync(join(repo2, ".git"), { recursive: true });
    const configPath = join(home, ".engram", "config.json");

    try {
      const proc = Bun.spawn({
        cmd: [
          "bun",
          join(import.meta.dir, "../../src/cli/index.ts"),
          "connect",
          "git",
          `--roots=${repo1},${repo2}`,
          "--json",
        ],
        env: { ...process.env, HOME: home, ENGRAM_CONFIG: configPath },
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const result = JSON.parse(stdout);

      // Regression guard: old broken path returns actions: ["help"]
      expect(result.data.actions).not.toContain("help");
      expect(result.data.actions).toContain("patched config");
    } finally {
      Bun.spawnSync(["rm", "-rf", home]);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. Dispatch — unknown source
// ---------------------------------------------------------------------------

describe("dispatch error cases", () => {
  it("returns error for unknown source", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const db = makeDb();
    const res = await runConnect({
      // deliberately unknown source
      source: "bogus" as any,
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(false);
    expect(res.error).toContain("no connector registered");
  });
});

// ---------------------------------------------------------------------------
// 11. `connected: true` flag is written on successful connect
// ---------------------------------------------------------------------------

describe("connected flag write on connect()", () => {
  it("claude: success writes sources.claude.connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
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
    const stored = loadConfig();
    expect(stored.sources.claude?.connected).toBe(true);
  });

  it("codex: idempotent path success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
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
    const stored = loadConfig();
    expect(stored.sources.codex?.connected).toBe(true);
  });

  it("codex: settings-fallback success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".codex"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "codex",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: () => ({
        lines: (async function* () {})(),
        exited: Promise.resolve(0),
      }),
    });
    db.close();

    expect(res.ok).toBe(true);
    const stored = loadConfig();
    expect(stored.sources.codex?.connected).toBe(true);
  });

  it("openclaw: success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    const binDir = join(home, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = binDir;

    const db = makeDb();
    try {
      const res = await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(0),
      });
      expect(res.ok).toBe(true);
      const stored = loadConfig();
      expect(stored.sources.openclaw?.connected).toBe(true);
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });

  it("git: --roots success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    const rootA = join(home, "projA");
    mkdirSync(rootA);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    const stored = loadConfig();
    expect(stored.sources.git?.connected).toBe(true);
  });

  it("git: --discover does NOT write connected (read-only mode)", async () => {
    const home = makeHome();
    scopedConfigPath(home);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { discover: true },
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    const stored = loadConfig();
    expect(stored.sources.git?.connected).toBeUndefined();
  });

  it("gmail: success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "gmail.creds.json"), "{}");
    process.env.ENGRAM_GMAIL_CREDS = join(home, ".engram", "gmail.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    const stored = loadConfig();
    expect(stored.sources.gmail?.connected).toBe(true);
  });

  it("calendar: success writes connected = true", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    writeFileSync(join(home, ".engram", "calendar.creds.json"), "{}");
    process.env.ENGRAM_CALENDAR_CREDS = join(home, ".engram", "calendar.creds.json");

    const db = makeDb();
    const res = await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    const stored = loadConfig();
    expect(stored.sources.calendar?.connected).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 12. disconnect() writes connected: false
// ---------------------------------------------------------------------------

describe("connected flag on disconnect()", () => {
  it("claude: disconnect writes connected = false", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify([{ name: "engram" }]),
    );

    const db = makeDb();
    await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.claude?.connected).toBe(true);

    const res = await runDisconnect({
      source: "claude",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(loadConfig().sources.claude?.connected).toBe(false);
  });

  it("codex: disconnect writes connected = false", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".codex"), { recursive: true });

    const db = makeDb();
    await runConnect({
      source: "codex",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.codex?.connected).toBe(true);

    const res = await runDisconnect({
      source: "codex",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(loadConfig().sources.codex?.connected).toBe(false);
  });

  it("git: disconnect writes connected = false", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    const rootA = join(home, "projA");
    mkdirSync(rootA);

    const db = makeDb();
    await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.git?.connected).toBe(true);

    const res = await runDisconnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(loadConfig().sources.git?.connected).toBe(false);
  });

  it("openclaw: disconnect writes connected = false", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    const binDir = join(home, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = binDir;

    const db = makeDb();
    try {
      await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(0),
      });
      expect(loadConfig().sources.openclaw?.connected).toBe(true);

      const res = await runDisconnect({
        source: "openclaw",
        home,
        db,
        cfg: loadConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(0),
      });
      expect(res.ok).toBe(true);
      expect(loadConfig().sources.openclaw?.connected).toBe(false);
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });

  it("gmail: disconnect writes connected = false (creds preserved)", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    const credsPath = join(home, ".engram", "gmail.creds.json");
    writeFileSync(credsPath, "{}");
    process.env.ENGRAM_GMAIL_CREDS = credsPath;

    const db = makeDb();
    await runConnect({
      source: "gmail",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.gmail?.connected).toBe(true);

    const res = await runDisconnect({
      source: "gmail",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.message).toContain("creds file preserved");
    expect(loadConfig().sources.gmail?.connected).toBe(false);
    // Creds file MUST still exist
    expect(existsSync(credsPath)).toBe(true);
  });

  it("calendar: disconnect writes connected = false (creds preserved)", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".engram"), { recursive: true });
    const credsPath = join(home, ".engram", "calendar.creds.json");
    writeFileSync(credsPath, "{}");
    process.env.ENGRAM_CALENDAR_CREDS = credsPath;

    const db = makeDb();
    await runConnect({
      source: "calendar",
      home,
      db,
      cfg: baseConfig(),
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.calendar?.connected).toBe(true);

    const res = await runDisconnect({
      source: "calendar",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(res.ok).toBe(true);
    expect(res.message).toContain("creds file preserved");
    expect(loadConfig().sources.calendar?.connected).toBe(false);
    expect(existsSync(credsPath)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 13. Connect+Disconnect round-trip is idempotent
// ---------------------------------------------------------------------------

describe("connect/disconnect round-trip idempotency", () => {
  it("git: connect → disconnect → connect → disconnect ends at connected=false", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    const rootA = join(home, "projA");
    mkdirSync(rootA);

    const db = makeDb();
    await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.git?.connected).toBe(true);

    await runDisconnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.git?.connected).toBe(false);

    // Note: post-disconnect, sources.git.roots is removed, so we have to pass
    // roots flag again. This mirrors real-world behavior.
    await runConnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(0),
    });
    expect(loadConfig().sources.git?.connected).toBe(true);

    await runDisconnect({
      source: "git",
      home,
      db,
      cfg: loadConfig(),
      spawn: stubSpawn(0),
    });
    db.close();

    expect(loadConfig().sources.git?.connected).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 14. Rollback path: verify failure → connected NOT written
// ---------------------------------------------------------------------------

describe("rollback: verify-fail leaves connected unset", () => {
  it("claude: verify fail → connected NOT written", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".claude"), { recursive: true });

    const db = makeDb();
    const res = await runConnect({
      source: "claude",
      home,
      db,
      cfg: baseConfig(),
      flags: { settingsFallback: true },
      spawn: stubSpawn(1), // verify fails
    });
    db.close();

    expect(res.ok).toBe(false);
    const stored = loadConfig();
    // connected MUST NOT be true on rollback path
    expect(stored.sources.claude?.connected).not.toBe(true);
  });

  it("openclaw: verify fail → connected NOT written", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    const binDir = join(home, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = binDir;

    const db = makeDb();
    try {
      const res = await runConnect({
        source: "openclaw",
        home,
        db,
        cfg: baseConfig(),
        flags: {
          _openclawShell: fakeOpenclawShell(),
          _openclawPluginDir: makePluginSourceDir(),
        },
        spawn: stubSpawn(1), // verify fails
      });

      expect(res.ok).toBe(false);
      const stored = loadConfig();
      expect(stored.sources.openclaw?.connected).not.toBe(true);
    } finally {
      db.close();
      if (origPath !== undefined) process.env.PATH = origPath;
    }
  });

  it("git: verify fail → connected NOT written", async () => {
    const home = makeHome();
    scopedConfigPath(home);
    const rootA = join(home, "projA");
    mkdirSync(rootA);

    const db = makeDb();
    const res = await runConnect({
      source: "git",
      home,
      db,
      cfg: baseConfig(),
      flags: { roots: rootA },
      spawn: stubSpawn(1), // verify fails
    });
    db.close();

    expect(res.ok).toBe(false);
    const stored = loadConfig();
    expect(stored.sources.git?.connected).not.toBe(true);
  });
});
