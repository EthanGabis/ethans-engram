import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetConfigCache } from "../../src/config";

describe("callOllama model resolution (env > config > fallback)", () => {
  const origEnvModel = process.env.ENGRAM_MODEL;
  const origEnvConfig = process.env.ENGRAM_CONFIG;
  let tmpDir: string;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-model-resolve-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (origEnvModel === undefined) delete process.env.ENGRAM_MODEL;
    else process.env.ENGRAM_MODEL = origEnvModel;
    if (origEnvConfig === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = origEnvConfig;
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function stubFetch(): { restore: () => void; getModel: () => string | undefined } {
    let captured: string | undefined;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      captured = JSON.parse(init.body).model;
      return new Response(
        JSON.stringify({ message: { content: "CONTENT: x\nSUMMARY: x" } }),
        { status: 200 }
      );
    }) as any;
    return {
      restore: () => { globalThis.fetch = orig; },
      getModel: () => captured,
    };
  }

  it("uses ENGRAM_MODEL env var when set, even if config disagrees", async () => {
    // Config says qwen3:8b, env overrides to a sentinel value.
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ user: { emails: [], timezone: "UTC" }, model: "qwen3:8b", ollama_host: "http://127.0.0.1:11434", sources: {} }));
    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_MODEL = "env-wins-model";

    const stub = stubFetch();
    try {
      const { callOllama } = await import("../../src/narrate/ollama");
      await callOllama("sys", "user");
      expect(stub.getModel()).toBe("env-wins-model");
    } finally {
      stub.restore();
    }
  });

  it("falls back to config.model when ENGRAM_MODEL is unset", async () => {
    delete process.env.ENGRAM_MODEL;
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ user: { emails: [], timezone: "UTC" }, model: "config-model-name", ollama_host: "http://127.0.0.1:11434", sources: {} }));
    process.env.ENGRAM_CONFIG = cfgPath;

    const stub = stubFetch();
    try {
      const { callOllama } = await import("../../src/narrate/ollama");
      await callOllama("sys", "user");
      expect(stub.getModel()).toBe("config-model-name");
    } finally {
      stub.restore();
    }
  });

  it("falls back to the default narrator when both ENGRAM_MODEL and config are absent", async () => {
    delete process.env.ENGRAM_MODEL;
    // Point ENGRAM_CONFIG at a non-existent file → loadConfig returns DEFAULT_CONFIG,
    // whose model field is the default narrator.
    process.env.ENGRAM_CONFIG = join(tmpDir, "does-not-exist.json");

    const stub = stubFetch();
    try {
      const { callOllama } = await import("../../src/narrate/ollama");
      await callOllama("sys", "user");
      expect(stub.getModel()).toBe("qwen3.6:35b-a3b-q4_K_M");
    } finally {
      stub.restore();
    }
  });

  it("respects explicit opts.model override regardless of env / config", async () => {
    process.env.ENGRAM_MODEL = "qwen3:8b";
    const stub = stubFetch();
    try {
      const { callOllama } = await import("../../src/narrate/ollama");
      await callOllama("sys", "user", { model: "explicit-override" });
      expect(stub.getModel()).toBe("explicit-override");
    } finally {
      stub.restore();
    }
  });

  it("resolveModel() returns env value when set", async () => {
    process.env.ENGRAM_MODEL = "from-env";
    const { resolveModel } = await import("../../src/narrate/ollama");
    expect(resolveModel()).toBe("from-env");
  });

  it("resolveModel() returns config.model when env unset", async () => {
    delete process.env.ENGRAM_MODEL;
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ user: { emails: [], timezone: "UTC" }, model: "from-config", ollama_host: "http://127.0.0.1:11434", sources: {} }));
    process.env.ENGRAM_CONFIG = cfgPath;
    const { resolveModel } = await import("../../src/narrate/ollama");
    expect(resolveModel()).toBe("from-config");
  });
});
