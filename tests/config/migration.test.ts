import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resetConfigCache, configPath } from "../../src/config";

describe("connected-migration v1: grandfather pre-existing sources on first load", () => {
  let tmpDir: string;
  let cfgPath: string;
  let credsHome: string;
  let origCfgEnv: string | undefined;
  let origGmailEnv: string | undefined;
  let origCalEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-mig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    cfgPath = join(tmpDir, "config.json");
    credsHome = join(tmpDir, "creds-home");
    mkdirSync(credsHome, { recursive: true });

    origCfgEnv = process.env.ENGRAM_CONFIG;
    origGmailEnv = process.env.ENGRAM_GMAIL_CREDS;
    origCalEnv = process.env.ENGRAM_CALENDAR_CREDS;
    process.env.ENGRAM_CONFIG = cfgPath;
    // Default both creds env vars to non-existent paths in tmpDir; tests that
    // need them present will write the file.
    process.env.ENGRAM_GMAIL_CREDS = join(credsHome, "gmail.creds.json");
    process.env.ENGRAM_CALENDAR_CREDS = join(credsHome, "calendar.creds.json");
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origCfgEnv === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = origCfgEnv;
    if (origGmailEnv === undefined) delete process.env.ENGRAM_GMAIL_CREDS;
    else process.env.ENGRAM_GMAIL_CREDS = origGmailEnv;
    if (origCalEnv === undefined) delete process.env.ENGRAM_CALENDAR_CREDS;
    else process.env.ENGRAM_CALENDAR_CREDS = origCalEnv;
  });

  function readRaw(): any {
    return JSON.parse(readFileSync(cfgPath, "utf-8"));
  }

  it("scenario 1: fresh install (no config file) — no migration runs, no sentinel written", () => {
    expect(existsSync(cfgPath)).toBe(false);
    const cfg = loadConfig();
    // DEFAULT_CONFIG returned; no sentinel field.
    expect(cfg.meta?.connected_migration_v1).toBeUndefined();
    // Critically, no file was created.
    expect(existsSync(cfgPath)).toBe(false);
  });

  it("scenario 2: pre-existing claude.path triggers migration; only claude flipped, sentinel set", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { claude: { path: "/home/u/.claude/projects" } },
      }),
    );
    const cfg = loadConfig();
    expect(cfg.sources.claude?.connected).toBe(true);
    expect(cfg.sources.claude?.path).toBe("/home/u/.claude/projects"); // path preserved
    expect(cfg.sources.codex?.connected).toBeUndefined();
    expect(cfg.sources.git?.connected).toBeUndefined();
    expect(cfg.sources.openclaw?.connected).toBeUndefined();
    expect(cfg.sources.gmail?.connected).toBeUndefined();
    expect(cfg.sources.calendar?.connected).toBeUndefined();
    expect(typeof cfg.meta?.connected_migration_v1).toBe("number");

    const raw = readRaw();
    expect(raw.sources.claude.connected).toBe(true);
    expect(typeof raw.meta.connected_migration_v1).toBe("number");
  });

  it("scenario 3: all six sources set in config — all six get connected:true after migration", () => {
    // Create gmail+calendar creds files so those two grandfather correctly.
    writeFileSync(process.env.ENGRAM_GMAIL_CREDS!, "{}");
    writeFileSync(process.env.ENGRAM_CALENDAR_CREDS!, "{}");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {
          claude: { path: "/h/.claude/projects" },
          codex: { path: "/h/.codex" },
          openclaw: { path: "/h/.openclaw/agents" },
          git: { roots: ["/h/projects"] },
          gmail: { mode: "imap" },
          calendar: { ical_url: "https://example.com/cal.ics" },
        },
      }),
    );
    const cfg = loadConfig();
    expect(cfg.sources.claude?.connected).toBe(true);
    expect(cfg.sources.codex?.connected).toBe(true);
    expect(cfg.sources.openclaw?.connected).toBe(true);
    expect(cfg.sources.git?.connected).toBe(true);
    expect(cfg.sources.gmail?.connected).toBe(true);
    expect(cfg.sources.calendar?.connected).toBe(true);
    expect(typeof cfg.meta?.connected_migration_v1).toBe("number");

    // Persisted to disk too.
    const raw = readRaw();
    for (const k of ["claude", "codex", "openclaw", "git", "gmail", "calendar"]) {
      expect(raw.sources[k].connected).toBe(true);
    }
  });

  it("scenario 4: already-migrated config (sentinel present) — no-op, file unchanged", () => {
    // Both connected-migration and user-primary-migration are already done:
    // sentinel present + no legacy `user.emails` field. Asserts that double-
    // migrated configs aren't gratuitously rewritten on subsequent loads.
    const before = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: { claude: { path: "/h/.claude/projects" } }, // intentionally NO connected flag
      meta: { connected_migration_v1: 1234567890 },
    };
    writeFileSync(cfgPath, JSON.stringify(before, null, 2));
    const beforeMtime = readFileSync(cfgPath, "utf-8");

    const cfg = loadConfig();
    // Migration did NOT run, so connected stays undefined despite path being set.
    expect(cfg.sources.claude?.connected).toBeUndefined();
    expect(cfg.meta?.connected_migration_v1).toBe(1234567890);

    // Crucially: file content untouched (no rewrite).
    const afterContent = readFileSync(cfgPath, "utf-8");
    expect(afterContent).toBe(beforeMtime);
  });

  it("scenario 5: git.roots = [] (empty) — git does NOT get connected:true", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { git: { roots: [] } },
      }),
    );
    const cfg = loadConfig();
    expect(cfg.sources.git?.connected).toBeUndefined();
    expect(typeof cfg.meta?.connected_migration_v1).toBe("number"); // sentinel still set
  });

  it("scenario 6: gmail with no creds file AND no fixture_path — does NOT get connected:true", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { gmail: { mode: "imap" } }, // mode set but neither fixture nor creds
      }),
    );
    const cfg = loadConfig();
    expect(cfg.sources.gmail?.connected).toBeUndefined();
  });

  it("scenario 6b: gmail with fixture_path set (no creds) — DOES get connected:true", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { gmail: { mode: "fixture", fixture_path: "/some/fixture.json" } },
      }),
    );
    const cfg = loadConfig();
    expect(cfg.sources.gmail?.connected).toBe(true);
  });

  it("scenario 7: calendar with creds file present (no ical_url in config) — DOES get connected:true", () => {
    // Only creds file exists, config has no calendar block entry.
    writeFileSync(process.env.ENGRAM_CALENDAR_CREDS!, "{}");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
      }),
    );
    const cfg = loadConfig();
    // Migration creates a fresh calendar entry with connected:true since creds exist.
    expect(cfg.sources.calendar?.connected).toBe(true);
  });

  it("scenario 8 (crash): write failure mid-migration — sentinel does not land; next load retries", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { claude: { path: "/h/.claude/projects" } },
      }),
    );

    // Simulate a crash during persistence by making the parent dir unwritable.
    // The migration should still return the in-memory patched config (so this
    // load sees configured=true) but the file on disk should remain pre-migration.
    chmodSync(tmpDir, 0o555); // r-x; no write
    let cfg;
    try {
      cfg = loadConfig();
    } finally {
      chmodSync(tmpDir, 0o755); // restore for cleanup
    }
    // In-memory patched view present.
    expect(cfg.sources.claude?.connected).toBe(true);

    // But the file on disk has NO sentinel — proving the write was skipped.
    const raw = readRaw();
    expect(raw.meta?.connected_migration_v1).toBeUndefined();
    expect(raw.sources.claude.connected).toBeUndefined();

    // Next load should retry persistence successfully now that dir is writable.
    resetConfigCache();
    const cfg2 = loadConfig();
    expect(cfg2.sources.claude?.connected).toBe(true);
    const rawAfter = readRaw();
    expect(typeof rawAfter.meta.connected_migration_v1).toBe("number");
    expect(rawAfter.sources.claude.connected).toBe(true);
  });

  it("idempotency: double loadConfig() does not write twice or reset sentinel", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { claude: { path: "/h/.claude/projects" } },
      }),
    );
    const cfg1 = loadConfig();
    const sentinel1 = cfg1.meta?.connected_migration_v1;
    expect(typeof sentinel1).toBe("number");

    resetConfigCache();
    const cfg2 = loadConfig();
    expect(cfg2.meta?.connected_migration_v1).toBe(sentinel1!); // unchanged
  });

  it("ENGRAM_CONFIG env override is respected by migration", () => {
    const altPath = join(tmpDir, "alt.json");
    process.env.ENGRAM_CONFIG = altPath;
    writeFileSync(
      altPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: { codex: { path: "/h/.codex" } },
      }),
    );
    expect(configPath()).toBe(altPath);
    const cfg = loadConfig();
    expect(cfg.sources.codex?.connected).toBe(true);
    const raw = JSON.parse(readFileSync(altPath, "utf-8"));
    expect(raw.sources.codex.connected).toBe(true);
    expect(typeof raw.meta.connected_migration_v1).toBe("number");
  });
});

describe("user-primary migration: legacy user.emails → user.primary", () => {
  let tmpDir: string;
  let cfgPath: string;
  let origCfgEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-user-mig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    cfgPath = join(tmpDir, "config.json");
    origCfgEnv = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = cfgPath;
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origCfgEnv === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = origCfgEnv;
  });

  function readRaw(): any {
    return JSON.parse(readFileSync(cfgPath, "utf-8"));
  }

  it("case 1: legacy single-email + name → migrated to user.primary in returned shape", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: ["x@y.z"], name: "X", timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
      }),
    );
    const cfg = loadConfig();
    expect(cfg.user.primary?.email).toBe("x@y.z");
    expect(cfg.user.primary?.name).toBe("X");
    expect((cfg.user as any).emails).toBeUndefined();
    expect((cfg.user as any).name).toBeUndefined();
    expect(cfg.user.timezone).toBe("UTC");
  });

  it("case 2: on-disk config rewritten — emails+name removed, primary added", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: ["x@y.z"], name: "X", timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
      }),
    );
    loadConfig();
    const raw = readRaw();
    expect(raw.user.emails).toBeUndefined();
    expect(raw.user.name).toBeUndefined();
    expect(raw.user.primary).toEqual({ email: "x@y.z", name: "X" });
    expect(raw.user.timezone).toBe("UTC");
  });

  it("case 3: new-shape config is idempotent — no spurious rewrite", () => {
    // Both sentinels present so neither migration touches the file. Asserts
    // that an already-migrated config is byte-stable across loadConfig calls.
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          user: { primary: { email: "x@y.z" }, timezone: "UTC" },
          model: "qwen3:8b",
          ollama_host: "http://127.0.0.1:11434",
          sources: {},
          meta: { connected_migration_v1: 1234567890 },
        },
        null,
        2,
      ),
    );
    const before = readFileSync(cfgPath, "utf-8");
    const cfg = loadConfig();
    expect(cfg.user.primary?.email).toBe("x@y.z");
    const after = readFileSync(cfgPath, "utf-8");
    expect(after).toBe(before);
  });

  it("case 4: empty emails array — primary stays unset, emails field removed from disk", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
      }),
    );
    const cfg = loadConfig();
    expect(cfg.user.primary).toBeUndefined();
    expect((cfg.user as any).emails).toBeUndefined();
    const raw = readRaw();
    expect(raw.user.emails).toBeUndefined();
    expect(raw.user.primary).toBeUndefined();
  });

  it("case 5: multiple emails — first wins, rest dropped (no auto-alias)", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: {
          emails: ["a@x.z", "b@x.z", "c@x.z"],
          name: "Test User",
          timezone: "UTC",
        },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
      }),
    );
    const cfg = loadConfig();
    expect(cfg.user.primary?.email).toBe("a@x.z");
    expect(cfg.user.primary?.name).toBe("Test User");
    expect((cfg.user as any).emails).toBeUndefined();
    // emails[1..] are documented to NOT auto-convert to alias notes — assert
    // they're absent from any user-shape field. User re-runs `engram connect
    // <source>` to re-capture them.
    const serialized = JSON.stringify(cfg);
    expect(serialized).not.toContain("b@x.z");
    expect(serialized).not.toContain("c@x.z");
  });
});
