import { describe, expect, test, mock } from "bun:test";
import { promisify } from "node:util";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(type = "agent", action = "bootstrap") {
  return { type, action, context: { bootstrapFiles: [] as unknown[] } };
}

type ExecResult = { stdout: string; stderr: string };

// node's real execFile has util.promisify.custom that resolves {stdout, stderr}.
// We must attach the same symbol so promisify(mockExecFile) behaves identically.
function makeExecFile(
  skillResult: ExecResult | Error,
  snapshotResult: ExecResult | Error,
) {
  function execFileMock(_bin: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void): void {
    const cmd = (args as string[])[0];
    const result = cmd === "skill" ? skillResult : snapshotResult;
    if (result instanceof Error) {
      cb(result, "", "");
    } else {
      cb(null, result.stdout, result.stderr);
    }
  }

  // Attach promisify.custom so promisify resolves {stdout, stderr} not just stdout
  (execFileMock as unknown as Record<symbol, unknown>)[promisify.custom] = (
    _bin: string,
    args: string[],
    _opts: unknown,
  ): Promise<ExecResult> => {
    const cmd = args[0];
    const result = cmd === "skill" ? skillResult : snapshotResult;
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(result);
  };

  return execFileMock;
}

// ---------------------------------------------------------------------------
// 1. Happy path — both commands succeed → 2 bootstrapFiles pushed
// ---------------------------------------------------------------------------

describe("openclaw handler — happy path", () => {
  test("agent:bootstrap with both outputs → pushes BOOTSTRAP.md and MEMORY.md", async () => {
    mock.module("node:child_process", () => ({
      execFile: makeExecFile(
        { stdout: "# Skill content", stderr: "" },
        { stdout: "# Memory content", stderr: "" },
      ),
      exec: () => {},
      spawn: () => ({}),
      spawnSync: () => ({}),
      execSync: () => Buffer.from(""),
      execFileSync: () => Buffer.from(""),
      fork: () => ({}),
    }));

    const { default: handler } = await import("../../plugins/openclaw/handler.js");
    const event = makeEvent();
    await handler(event);

    expect(event.context.bootstrapFiles.length).toBe(2);

    const bootstrap = (event.context.bootstrapFiles as Array<Record<string, unknown>>).find((f) => f["name"] === "BOOTSTRAP.md");
    expect(bootstrap).toBeDefined();
    expect(bootstrap!["path"]).toBe("(engram-hook)");
    expect(bootstrap!["content"]).toBe("# Skill content");
    expect(bootstrap!["missing"]).toBe(false);

    const memory = (event.context.bootstrapFiles as Array<Record<string, unknown>>).find((f) => f["name"] === "MEMORY.md");
    expect(memory).toBeDefined();
    expect(memory!["path"]).toBe("(engram-hook)");
    expect(memory!["content"]).toBe("# Memory content");
    expect(memory!["missing"]).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Non-bootstrap event → no mutation
// ---------------------------------------------------------------------------

describe("openclaw handler — non-bootstrap event", () => {
  test("event.type=command → bootstrapFiles unchanged", async () => {
    mock.module("node:child_process", () => ({
      execFile: makeExecFile(
        { stdout: "# Skill content", stderr: "" },
        { stdout: "# Memory content", stderr: "" },
      ),
      exec: () => {},
      spawn: () => ({}),
      spawnSync: () => ({}),
      execSync: () => Buffer.from(""),
      execFileSync: () => Buffer.from(""),
      fork: () => ({}),
    }));

    const { default: handler } = await import("../../plugins/openclaw/handler.js");
    const event = makeEvent("command", "run");
    await handler(event);

    expect(event.context.bootstrapFiles.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. engram missing on PATH → both fail silent, handler doesn't throw
// ---------------------------------------------------------------------------

describe("openclaw handler — engram not on PATH", () => {
  test("both execFile calls throw → no files pushed, no throw", async () => {
    const notFound = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    mock.module("node:child_process", () => ({
      execFile: makeExecFile(notFound, notFound),
      exec: () => {},
      spawn: () => ({}),
      spawnSync: () => ({}),
      execSync: () => Buffer.from(""),
      execFileSync: () => Buffer.from(""),
      fork: () => ({}),
    }));

    const { default: handler } = await import("../../plugins/openclaw/handler.js");
    const event = makeEvent();
    await expect(handler(event)).resolves.toBeUndefined();
    expect(event.context.bootstrapFiles.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. skill succeeds, snapshot times out → only BOOTSTRAP.md pushed
// ---------------------------------------------------------------------------

describe("openclaw handler — snapshot timeout", () => {
  test("skill ok + snapshot timeout → only BOOTSTRAP.md pushed, no throw", async () => {
    const timeout = Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
    mock.module("node:child_process", () => ({
      execFile: makeExecFile(
        { stdout: "# Skill content", stderr: "" },
        timeout,
      ),
      exec: () => {},
      spawn: () => ({}),
      spawnSync: () => ({}),
      execSync: () => Buffer.from(""),
      execFileSync: () => Buffer.from(""),
      fork: () => ({}),
    }));

    const { default: handler } = await import("../../plugins/openclaw/handler.js");
    const event = makeEvent();
    await expect(handler(event)).resolves.toBeUndefined();

    expect(event.context.bootstrapFiles.length).toBe(1);
    expect((event.context.bootstrapFiles as Array<Record<string, unknown>>)[0]!["name"]).toBe("BOOTSTRAP.md");
  });
});

// ---------------------------------------------------------------------------
// 5. Both succeed with empty stdout → no files pushed
// ---------------------------------------------------------------------------

describe("openclaw handler — empty stdout guard", () => {
  test("both commands return empty string → no files pushed", async () => {
    mock.module("node:child_process", () => ({
      execFile: makeExecFile(
        { stdout: "   ", stderr: "" },
        { stdout: "", stderr: "" },
      ),
      exec: () => {},
      spawn: () => ({}),
      spawnSync: () => ({}),
      execSync: () => Buffer.from(""),
      execFileSync: () => Buffer.from(""),
      fork: () => ({}),
    }));

    const { default: handler } = await import("../../plugins/openclaw/handler.js");
    const event = makeEvent();
    await handler(event);

    expect(event.context.bootstrapFiles.length).toBe(0);
  });
});
