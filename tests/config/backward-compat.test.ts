import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resetConfigCache } from "../../src/config";

describe("backward-compat: config without user_actor or sources.openclaw", () => {
  let tmpDir: string;
  let origEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-compat-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    origEnv = process.env.ENGRAM_CONFIG;
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origEnv === undefined) {
      delete process.env.ENGRAM_CONFIG;
    } else {
      process.env.ENGRAM_CONFIG = origEnv;
    }
  });

  it("loads cleanly when config.json has no user_actor or sources.openclaw", () => {
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: ["test@example.com"], timezone: "UTC" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {
          claude: { path: "/home/user/.claude/projects" },
          git: { roots: ["/home/user/projects"] },
        },
      }),
    );
    process.env.ENGRAM_CONFIG = cfgPath;

    const cfg = loadConfig();
    expect(cfg.user.primary?.email).toBe("test@example.com");
    expect(cfg.sources.claude?.path).toBe("/home/user/.claude/projects");
    // user_actor falls back to DEFAULT_CONFIG.user_actor when absent from file
    expect(cfg.user_actor).toBe("user");
    // sources.openclaw is absent because the config file's sources block wins
    // (shallow merge) — that's expected behavior; no crash is the key assertion
  });

  it("missing config file entirely → defaults apply with no crash", () => {
    process.env.ENGRAM_CONFIG = join(tmpDir, "does-not-exist.json");
    const cfg = loadConfig();
    expect(cfg.model).toBe("qwen3.6:35b-a3b-q4_K_M");
    expect(cfg.user_actor).toBe("user");
    expect(cfg.sources.openclaw?.path).toContain(".openclaw");
    expect(cfg.sources.git?.roots).toEqual([]);
    // Critical: no migration sentinel on a fresh install — sentinel writing
    // requires a real config file. See scenario 1 in migration.test.ts.
    expect(cfg.meta?.connected_migration_v1).toBeUndefined();
  });
});
