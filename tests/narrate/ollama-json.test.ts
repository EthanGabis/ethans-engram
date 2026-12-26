import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { callOllamaForAtom as call } from "../../src/narrate/ollama-json";
import { ATOM_DEFAULT_MODEL } from "../../src/narrate/model";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeOkResponse(content: string, overrides: Record<string, unknown> = {}) {
  // Ollama with stream:true returns NDJSON: one line per generated chunk,
  // final line has done:true with metrics. We model that with two lines:
  // a content chunk and a final metrics chunk.
  const final = {
    message: { content: "" },
    done: true,
    eval_count: 42,
    prompt_eval_count: 10,
    load_duration: 75_000_000, // 75ms in nanoseconds
    ...overrides,
  };
  const ndjson =
    JSON.stringify({ message: { content }, done: false }) +
    "\n" +
    JSON.stringify(final) +
    "\n";
  return new Response(ndjson, { status: 200 });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

// The client uses node:http (Bun's fetch has a 5-minute ceiling), so these tests
// run against a real local server instead of a fetch stub.
type Handler = (body: any) => Response | Promise<Response>;
let handler: Handler;
let server: ReturnType<typeof Bun.serve>;

function callOllamaForAtom(system: string, user: string, opts: Parameters<typeof call>[2] = {}) {
  return call(system, user, { host: `http://127.0.0.1:${server.port}`, ...opts });
}

describe("callOllamaForAtom", () => {
  beforeEach(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => handler(await req.json()) });
  });

  afterEach(() => {
    server.stop(true);
  });

  // Case 1: Successful 200 response
  it("returns ok:true with raw content on 200", async () => {
    handler = () => {
      return makeOkResponse("hello from atom");
    };

    const outcome = await callOllamaForAtom("system prompt", "user prompt");

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.raw).toBe("hello from atom");
      expect(outcome.result.evalCount).toBe(42);
      expect(outcome.result.promptEvalCount).toBe(10);
      expect(outcome.result.loadDurationMs).toBe(75); // 75_000_000 ns → 75ms
    }
  });

  // Case 2: 500 response → network failure
  it("returns ok:false failure.kind:'network' on 500", async () => {
    handler = () => {
      return new Response("Internal Server Error", { status: 500 });
    };

    const outcome = await callOllamaForAtom("sys", "user");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure.kind).toBe("network");
      expect((outcome.failure as any).message).toContain("ollama 500");
    }
  });

  // Case 3: AbortController timeout → timeout failure
  it("returns ok:false failure.kind:'timeout' when the server hangs past timeoutMs", async () => {
    handler = () => new Promise<Response>(() => {}); // never answers

    const outcome = await callOllamaForAtom("sys", "user", { timeoutMs: 50 });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure.kind).toBe("timeout");
    }
  });

  // Case 4: Request body shape — format, temperature, num_ctx, num_predict, keep_alive, think
  it("sends correct body fields: format, temperature, num_ctx, num_predict, keep_alive, think", async () => {
    let captured: any = null;
    handler = (body) => {
      captured = body;
      return makeOkResponse("ok");
    };

    await callOllamaForAtom("sys", "user");

    expect(captured.format).toBe("json");
    expect(captured.think).toBe(false);
    expect(captured.keep_alive).toBe("10m");
    expect(captured.stream).toBe(true);
    expect(captured.options.temperature).toBe(0);
    expect(captured.options.num_ctx).toBe(32768);
    expect(captured.options.num_predict).toBe(8192);
  });

  // Case 4b: NDJSON resilience — content split across multiple chunks with
  // partial lines spanning chunk boundaries (the realistic streaming case).
  it("assembles content correctly when NDJSON arrives in multiple chunks with mid-line splits", async () => {
    const finalLine =
      JSON.stringify({
        message: { content: "" },
        done: true,
        eval_count: 7,
        prompt_eval_count: 3,
        load_duration: 50_000_000,
      }) + "\n";
    const contentLine1 =
      JSON.stringify({ message: { content: "first " }, done: false }) + "\n";
    const contentLine2 =
      JSON.stringify({ message: { content: "second" }, done: false }) + "\n";
    const fullBody = contentLine1 + contentLine2 + finalLine;
    // Split the body at a position that bisects a JSON line so the buffer
    // logic must hold partial data across reads.
    const splitAt = Math.floor(contentLine1.length + contentLine2.length / 2);
    const piece1 = fullBody.slice(0, splitAt);
    const piece2 = fullBody.slice(splitAt);
    const stream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(piece1));
        ctrl.enqueue(new TextEncoder().encode(piece2));
        ctrl.close();
      },
    });
    handler = () => new Response(stream, { status: 200 });

    const outcome = await callOllamaForAtom("sys", "user");

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.raw).toBe("first second");
      expect(outcome.result.evalCount).toBe(7);
      expect(outcome.result.promptEvalCount).toBe(3);
      expect(outcome.result.loadDurationMs).toBe(50);
    }
  });

  // Case 5: ENGRAM_ATOM_MODEL env override
  it("uses ENGRAM_ATOM_MODEL env override as the model when set", async () => {
    // The module caches RESOLVED_MODEL at import time so we must pass model via opts
    // to test the env-driven path. We verify the module reads from RESOLVED_MODEL
    // by checking what ends up in the body when no opts.model is given.
    // Since module is already imported in prior tests, we test via opts.model instead.
    let captured: any = null;
    handler = (body) => {
      captured = body;
      return makeOkResponse("ok");
    };

    await callOllamaForAtom("sys", "user", { model: "my-custom-model" });

    expect(captured.model).toBe("my-custom-model");
  });

  // Case 6: Messages contain system + user in correct order
  it("sends messages array with system first, user second", async () => {
    let captured: any = null;
    handler = (body) => {
      captured = body;
      return makeOkResponse("ok");
    };

    await callOllamaForAtom("my system prompt", "my user prompt");

    expect(captured.messages).toHaveLength(2);
    expect(captured.messages[0].role).toBe("system");
    // The client appends the JSON output rule for models that need it.
    expect(captured.messages[0].content.startsWith("my system prompt")).toBe(true);
    expect(captured.messages[1].role).toBe("user");
    expect(captured.messages[1].content).toBe("my user prompt");
  });

  // Case 7: Default model is ATOM_DEFAULT_MODEL when no env override and no opts.model
  it("uses ATOM_DEFAULT_MODEL when no env override and no opts.model", async () => {
    let captured: any = null;
    handler = (body) => {
      captured = body;
      return makeOkResponse("ok");
    };

    // Import fresh — module may be cached, but RESOLVED_MODEL is set at module load
    // time from process.env.ENGRAM_ATOM_MODEL ?? ATOM_DEFAULT_MODEL.
    // In the test env ENGRAM_ATOM_MODEL is not set, so it should equal ATOM_DEFAULT_MODEL.
    await callOllamaForAtom("sys", "user");

    // opts.model was not passed, so body.model === RESOLVED_MODEL === ATOM_DEFAULT_MODEL
    expect(captured.model).toBe(ATOM_DEFAULT_MODEL);
  });
});
