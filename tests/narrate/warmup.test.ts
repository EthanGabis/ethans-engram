import { describe, it, expect } from "bun:test";

describe("warmupOllama", () => {
  it("resolves with {ms} on successful stubbed response", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: { content: "" } }), { status: 200 })) as any;
    try {
      const { warmupOllama } = await import("../../src/narrate/ollama");
      const result = await warmupOllama({ host: "http://127.0.0.1:11434", model: "qwen3:8b" });
      expect(result.ms).toBeGreaterThanOrEqual(0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("throws on non-ok HTTP response", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response("internal error", { status: 500 })) as any;
    try {
      const { warmupOllama } = await import("../../src/narrate/ollama");
      await expect(warmupOllama({ host: "http://127.0.0.1:11434", model: "qwen3:8b" })).rejects.toThrow(/warmup 500/);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("throws on network error (ECONNREFUSED)", async () => {
    // Use a port nothing is listening on — no stub needed
    const { warmupOllama } = await import("../../src/narrate/ollama");
    await expect(warmupOllama({
      host: "http://127.0.0.1:19999",
      model: "qwen3:8b",
      timeoutMs: 2000,
    })).rejects.toThrow();
  });
});
