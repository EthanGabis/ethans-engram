// Daemon `connected: true` strict gating — Phase 3 of the connected-semantic
// fix.
//
// Verifies that `enabledSources()` only returns sources whose config has
// `connected === true`, and that the full path from `loadConfig` (with
// grandfather migration) → `enabledSources` produces the right set across
// fresh-install, migrated-install, and connect/disconnect round-trip flows.

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { enabledSources } from "../../scripts/daemon";
import {
  DEFAULT_CONFIG,
  loadConfig,
  resetConfigCache,
  updateConfig,
  type EngramConfig,
} from "../../src/config";

const scratchDirs: string[] = [];

function makeScratch(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-connected-gating-"));
  scratchDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
  resetConfigCache();
  delete process.env.ENGRAM_CONFIG;
  delete process.env.ENGRAM_GMAIL_CREDS;
  delete process.env.ENGRAM_CALENDAR_CREDS;
});

function pointGmailCredsAway(scratch: string) {
  // Force gmail/calendar creds to a path inside the scratch dir so the
  // grandfather migration in loadConfig() doesn't pick up the real
  // ~/.engram/gmail.creds.json that exists on the dev machine.
  process.env.ENGRAM_GMAIL_CREDS = join(scratch, "gmail.creds.json");
  process.env.ENGRAM_CALENDAR_CREDS = join(scratch, "calendar.creds.json");
}

// ---------------------------------------------------------------------------
// 1. Fresh install (no config file): enabledSources returns []
// ---------------------------------------------------------------------------
describe("enabledSources — fresh install", () => {
  it("DEFAULT_CONFIG (no connected flags) returns []", () => {
    // DEFAULT_CONFIG auto-fills paths but has no `connected` flags. Strict
    // gating means enabledSources must return empty.
    expect(enabledSources(DEFAULT_CONFIG)).toEqual([]);
  });

  it("missing config file → loadConfig returns DEFAULT_CONFIG → enabledSources is []", () => {
    const scratch = makeScratch();
    const cfgPath = join(scratch, "config.json"); // does not exist
    process.env.ENGRAM_CONFIG = cfgPath;
    pointGmailCredsAway(scratch);
    resetConfigCache();

    const cfg = loadConfig();
    expect(enabledSources(cfg)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Migrated install: connected flags set + sentinel → enabledSources picks them
// ---------------------------------------------------------------------------
describe("enabledSources — migrated install", () => {
  it("returns the sources that have connected: true after migration sentinel is set", () => {
    const cfg: EngramConfig = {
      ...DEFAULT_CONFIG,
      sources: {
        claude: { path: "/tmp/.claude/projects", connected: true },
        git: { roots: ["/tmp/repos"], connected: true },
        codex: { path: "/tmp/.codex" }, // path set but not connected
        // gmail/calendar/openclaw absent
      },
      meta: { connected_migration_v1: 1_777_000_000 },
    };

    const enabled = enabledSources(cfg);
    expect(enabled).toContain("claude");
    expect(enabled).toContain("git");
    expect(enabled).not.toContain("codex");
    expect(enabled).not.toContain("gmail");
    expect(enabled).not.toContain("calendar");
    expect(enabled).not.toContain("openclaw");
  });
});

// ---------------------------------------------------------------------------
// 3. Path-only config (no migration sentinel): loadConfig runs migration,
// flips connected: true on path-set sources, then enabledSources picks them up.
// ---------------------------------------------------------------------------
describe("enabledSources — path-only config triggers migration", () => {
  it("loadConfig migration stamps connected: true → enabledSources returns those sources", () => {
    const scratch = makeScratch();
    mkdirSync(scratch, { recursive: true });
    const cfgPath = join(scratch, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {
          claude: { path: "/tmp/.claude/projects" },
          git: { roots: ["/tmp/repos"] },
        },
        // no meta.connected_migration_v1
      }),
    );

    process.env.ENGRAM_CONFIG = cfgPath;
    pointGmailCredsAway(scratch);
    resetConfigCache();

    const cfg = loadConfig();
    // Migration should have stamped connected: true on the path-set sources.
    expect(cfg.sources.claude?.connected).toBe(true);
    expect(cfg.sources.git?.connected).toBe(true);
    expect(cfg.meta?.connected_migration_v1).toBeGreaterThan(0);

    const enabled = enabledSources(cfg);
    expect(enabled).toContain("claude");
    expect(enabled).toContain("git");
    // Sources the user never set up should remain disabled.
    expect(enabled).not.toContain("gmail");
    expect(enabled).not.toContain("calendar");
    expect(enabled).not.toContain("openclaw");
  });
});

// ---------------------------------------------------------------------------
// 4. Connect-then-poll: empty config → updateConfig sets connected → enabled
// ---------------------------------------------------------------------------
describe("enabledSources — connect-then-poll", () => {
  it("updateConfig('sources.git.connected', true) flips git into enabledSources", async () => {
    const scratch = makeScratch();
    mkdirSync(scratch, { recursive: true });
    const cfgPath = join(scratch, "config.json");
    // Start with explicit migration sentinel so loadConfig doesn't auto-fire
    // the grandfather pass — we want to observe ONLY the updateConfig writes.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
        meta: { connected_migration_v1: 1_777_000_000 },
      }),
    );
    process.env.ENGRAM_CONFIG = cfgPath;
    pointGmailCredsAway(scratch);
    resetConfigCache();

    expect(enabledSources(loadConfig())).toEqual([]);

    await updateConfig("sources.git.connected", true);
    await updateConfig("sources.git.roots", ["/tmp/repos"]);
    resetConfigCache();

    const enabled = enabledSources(loadConfig());
    expect(enabled).toContain("git");
  });
});

// ---------------------------------------------------------------------------
// 5. Disconnect-then-stop-polling: connected git → flip false → not enabled
// ---------------------------------------------------------------------------
describe("enabledSources — disconnect-then-stop-polling", () => {
  it("updateConfig('sources.git.connected', false) removes git from enabledSources", async () => {
    const scratch = makeScratch();
    mkdirSync(scratch, { recursive: true });
    const cfgPath = join(scratch, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {
          git: { roots: ["/tmp/repos"], connected: true },
        },
        meta: { connected_migration_v1: 1_777_000_000 },
      }),
    );
    process.env.ENGRAM_CONFIG = cfgPath;
    pointGmailCredsAway(scratch);
    resetConfigCache();

    expect(enabledSources(loadConfig())).toContain("git");

    await updateConfig("sources.git.connected", false);
    resetConfigCache();

    const enabled = enabledSources(loadConfig());
    expect(enabled).not.toContain("git");
    // Roots are still set, but strict gating ignores them when connected is false.
    expect(loadConfig().sources.git?.roots).toEqual(["/tmp/repos"]);
  });
});
