import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { updateConfig, removeConfigKey, resetConfigCache } from "../../src/config";

describe("updateConfig / removeConfigKey — dotted-path helpers", () => {
  let tmpDir: string;
  let cfgPath: string;
  let origEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-update-cfg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    cfgPath = join(tmpDir, "config.json");
    origEnv = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = cfgPath;
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origEnv === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = origEnv;
  });

  function readRaw(): Record<string, any> {
    if (!existsSync(cfgPath)) return {};
    return JSON.parse(readFileSync(cfgPath, "utf-8"));
  }

  it("sets a new top-level key on a fresh file", async () => {
    await updateConfig("user_actor", "alice");
    const raw = readRaw();
    expect(raw.user_actor).toBe("alice");
  });

  it("respects ENGRAM_CONFIG env override", async () => {
    const altPath = join(tmpDir, "alt.json");
    process.env.ENGRAM_CONFIG = altPath;
    await updateConfig("model", "qwen3:8b");
    expect(existsSync(altPath)).toBe(true);
    expect(JSON.parse(readFileSync(altPath, "utf-8")).model).toBe("qwen3:8b");
  });

  it("overwrites an existing key preserving siblings", async () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({ user_actor: "old", model: "qwen3:8b", sources: { claude: { path: "/a" } } }),
    );
    await updateConfig("user_actor", "new");
    const raw = readRaw();
    expect(raw.user_actor).toBe("new");
    expect(raw.model).toBe("qwen3:8b");
    expect(raw.sources.claude.path).toBe("/a");
  });

  it("creates nested parents for dotted paths", async () => {
    await updateConfig("sources.openclaw.path", "/home/u/.openclaw");
    const raw = readRaw();
    expect(raw.sources.openclaw.path).toBe("/home/u/.openclaw");
  });

  it("nested set preserves sibling nested keys", async () => {
    await updateConfig("sources.claude.path", "/a");
    await updateConfig("sources.openclaw.path", "/b");
    await updateConfig("sources.git.roots", ["/c", "/d"]);
    const raw = readRaw();
    expect(raw.sources.claude.path).toBe("/a");
    expect(raw.sources.openclaw.path).toBe("/b");
    expect(raw.sources.git.roots).toEqual(["/c", "/d"]);
  });

  it("replaces a non-object value at a parent path when descending", async () => {
    // If sources.claude was accidentally a string, writing a nested key should
    // coerce it back to an object so the write succeeds.
    writeFileSync(cfgPath, JSON.stringify({ sources: { claude: "legacy-string" } }));
    await updateConfig("sources.claude.path", "/home/u/.claude/projects");
    const raw = readRaw();
    expect(raw.sources.claude).toEqual({ path: "/home/u/.claude/projects" });
  });

  it("removes a top-level key, preserving siblings", async () => {
    writeFileSync(cfgPath, JSON.stringify({ user_actor: "alice", model: "qwen3:8b" }));
    await removeConfigKey("user_actor");
    const raw = readRaw();
    expect("user_actor" in raw).toBe(false);
    expect(raw.model).toBe("qwen3:8b");
  });

  it("removes a nested key and prunes empty parents", async () => {
    writeFileSync(cfgPath, JSON.stringify({ sources: { openclaw: { path: "/x" } }, model: "m" }));
    await removeConfigKey("sources.openclaw.path");
    const raw = readRaw();
    // parent object should have been pruned since it's now empty
    expect(raw.sources?.openclaw).toBeUndefined();
    expect("sources" in raw).toBe(false);
    expect(raw.model).toBe("m");
  });

  it("removes a nested key but preserves non-empty sibling parents", async () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sources: {
          claude: { path: "/a" },
          openclaw: { path: "/b" },
        },
      }),
    );
    await removeConfigKey("sources.openclaw.path");
    const raw = readRaw();
    expect(raw.sources.claude.path).toBe("/a");
    expect(raw.sources.openclaw).toBeUndefined();
  });

  it("removeConfigKey is a no-op for missing paths", async () => {
    writeFileSync(cfgPath, JSON.stringify({ model: "m" }));
    await removeConfigKey("nothing.here.at.all");
    const raw = readRaw();
    expect(raw.model).toBe("m");
  });

  it("removeConfigKey on missing file is a no-op (does not create file)", async () => {
    expect(existsSync(cfgPath)).toBe(false);
    await removeConfigKey("anything");
    expect(existsSync(cfgPath)).toBe(false);
  });

  it("5 concurrent updateConfig calls all land with no partial writes", async () => {
    writeFileSync(cfgPath, JSON.stringify({ model: "initial" }));
    await Promise.all([
      updateConfig("sources.a.path", "/a"),
      updateConfig("sources.b.path", "/b"),
      updateConfig("sources.c.path", "/c"),
      updateConfig("sources.d.path", "/d"),
      updateConfig("sources.e.path", "/e"),
    ]);
    const raw = readRaw();
    // All 5 keys must be present. If locking were broken, last-writer-wins at
    // the FILE level would clobber 4 of them.
    expect(raw.sources.a.path).toBe("/a");
    expect(raw.sources.b.path).toBe("/b");
    expect(raw.sources.c.path).toBe("/c");
    expect(raw.sources.d.path).toBe("/d");
    expect(raw.sources.e.path).toBe("/e");
    expect(raw.model).toBe("initial");
  });

  it("concurrent set+remove on distinct keys both take effect", async () => {
    writeFileSync(cfgPath, JSON.stringify({ old: "value", model: "m" }));
    await Promise.all([updateConfig("sources.new.path", "/p"), removeConfigKey("old")]);
    const raw = readRaw();
    expect(raw.sources.new.path).toBe("/p");
    expect("old" in raw).toBe(false);
    expect(raw.model).toBe("m");
  });

  it("invalidates loadConfig cache after write", async () => {
    const { loadConfig } = await import("../../src/config");
    await updateConfig("user_actor", "first");
    expect(loadConfig().user_actor).toBe("first");
    await updateConfig("user_actor", "second");
    // loadConfig should reflect the new value because updateConfig invalidated
    // the cache; without that, loadConfig would still return "first".
    expect(loadConfig().user_actor).toBe("second");
  });
});
