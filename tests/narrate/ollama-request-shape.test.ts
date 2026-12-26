import { describe, it, expect } from "bun:test";

async function captureBody(optsOverride: Record<string, unknown> = {}): Promise<any> {
  let captured: any = null;
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    captured = JSON.parse(init.body);
    return new Response(
      JSON.stringify({ message: { content: "CONTENT: test\nSUMMARY: test" } }),
      { status: 200 }
    );
  }) as any;
  try {
    const { callOllama } = await import("../../src/narrate/ollama");
    await callOllama("sys", "user", optsOverride as any);
  } finally {
    globalThis.fetch = orig;
  }
  return captured;
}

describe("callOllama request body shape", () => {
  it("sends think:false at top-level AND in options by default", async () => {
    const body = await captureBody();
    expect(body.think).toBe(false);
    expect(body.options.think).toBe(false);
  });

  it("sends num_predict:4096 in options by default", async () => {
    const body = await captureBody();
    expect(body.options.num_predict).toBe(4096);
  });

  it("respects think:true override", async () => {
    const body = await captureBody({ think: true });
    expect(body.think).toBe(true);
    expect(body.options.think).toBe(true);
  });

  it("respects numPredict override", async () => {
    const body = await captureBody({ numPredict: 512 });
    expect(body.options.num_predict).toBe(512);
  });

  it("preserves temperature and num_ctx defaults", async () => {
    const body = await captureBody();
    expect(body.options.temperature).toBe(0.3);
    expect(body.options.num_ctx).toBe(16384);
  });

  it("default repeat_penalty is 1.1 (Ollama default, made explicit)", async () => {
    const body = await captureBody();
    expect(body.options.repeat_penalty).toBe(1.1);
  });

  it("default repeat_last_n is 512 (8x Ollama default to catch paragraph-scale repeats)", async () => {
    const body = await captureBody();
    expect(body.options.repeat_last_n).toBe(512);
  });

  it("respects repeatPenalty override", async () => {
    const body = await captureBody({ repeatPenalty: 1.2 });
    expect(body.options.repeat_penalty).toBe(1.2);
  });

  it("respects repeatLastN override", async () => {
    const body = await captureBody({ repeatLastN: 256 });
    expect(body.options.repeat_last_n).toBe(256);
  });
});
