import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetConfigCache } from "../../src/config";
import { getTZ, _resetTZForTest } from "../../src/clock";

describe("lazy TZ resolution", () => {
  let tmpDir: string;
  let cfgPath: string;
  let origCfgEnv: string | undefined;
  let origTzEnv: string | undefined;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `engram-tz-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    cfgPath = join(tmpDir, "config.json");
    origCfgEnv = process.env.ENGRAM_CONFIG;
    origTzEnv = process.env.ENGRAM_TZ;

    // Ensure ENGRAM_TZ does not shadow config-based resolution in these tests.
    delete process.env.ENGRAM_TZ;
    process.env.ENGRAM_CONFIG = cfgPath;

    resetConfigCache();
    _resetTZForTest();
  });

  afterEach(() => {
    resetConfigCache();
    _resetTZForTest();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origCfgEnv === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = origCfgEnv;
    if (origTzEnv === undefined) delete process.env.ENGRAM_TZ;
    else process.env.ENGRAM_TZ = origTzEnv;
  });

  it("reads timezone from ENGRAM_CONFIG-pointed config, not real ~/.engram/config.json", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "America/Chicago" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
        meta: { connected_migration_v1: 1 },
      }),
    );

    const tz = getTZ();
    expect(tz).toBe("America/Chicago");
  });

  it("returns UTC when config file is absent (fresh install)", () => {
    // cfgPath does not exist — simulates fresh install.
    const tz = getTZ();
    expect(tz).toBe("UTC");
  });

  it("ENGRAM_TZ env overrides config", () => {
    process.env.ENGRAM_TZ = "Asia/Tokyo";
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "America/Chicago" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
        meta: { connected_migration_v1: 1 },
      }),
    );

    const tz = getTZ();
    expect(tz).toBe("Asia/Tokyo");
  });

  it("_resetTZForTest() clears cache so next call re-resolves", () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        user: { emails: [], timezone: "Europe/London" },
        model: "qwen3:8b",
        ollama_host: "http://127.0.0.1:11434",
        sources: {},
        meta: { connected_migration_v1: 1 },
      }),
    );

    const first = getTZ();
    expect(first).toBe("Europe/London");

    // Simulate a different config for next load.
    _resetTZForTest();
    resetConfigCache();
    process.env.ENGRAM_TZ = "Pacific/Auckland";

    const second = getTZ();
    expect(second).toBe("Pacific/Auckland");
  });
});
