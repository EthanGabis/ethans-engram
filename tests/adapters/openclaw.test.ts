// End-to-end tests for src/connectors/openclaw/adapter.ts.
// Spawns the adapter as a subprocess with ENGRAM_OPENCLAW_PATH pointed at the
// shared fixture tree in tests/fixtures/openclaw/agents/. Asserts NDJSON output,
// exit codes, and --since-ts / --until-ts filtering.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ADAPTER_PATH = join(import.meta.dir, "..", "..", "src", "connectors", "openclaw", "adapter.ts");
const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "openclaw", "agents");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function runAdapter(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; events: unknown[]; stderr: string; stdout: string }> {
  const proc = Bun.spawn({
    cmd: ["bun", ADAPTER_PATH, ...args],
    env: { ...process.env, ENGRAM_OPENCLAW_PATH: FIXTURE_ROOT, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  const events = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { exitCode, events, stderr, stdout };
}

// ---------------------------------------------------------------------------
// Test 1: Happy path — all events emitted
// ---------------------------------------------------------------------------

describe("openclaw adapter — happy path", () => {
  test("exits 0 and emits all fixture events with required fields", async () => {
    const { exitCode, events } = await runAdapter(["--since-ts", "0", "--until-ts", "9999999999"]);

    expect(exitCode).toBe(0);

    // Fixtures contain 13 emittable events across 4 sessions:
    //   happy-path:          6 (3 user + 3 assistant, all with text)
    //   group-session:       2 (1 user + 1 assistant)
    //   content-variants:    3 (v1 user, v2 assistant with text, v9 user; rest skipped)
    //   assistant-agent:     2 (1 user + 1 assistant)
    expect(events.length).toBeGreaterThanOrEqual(13);

    for (const e of events) {
      const ev = e as Record<string, unknown>;
      expect(typeof ev.ts).toBe("number");
      expect(ev.source).toBe("openclaw");
      expect(["user_said", "agent_said"]).toContain(ev.type as string);
      expect(ev.payload).toBeTruthy();
      expect(Array.isArray(ev.subjects)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Test 2: --since-ts filter
// ---------------------------------------------------------------------------

describe("openclaw adapter — --since-ts filter", () => {
  test("tight time window returns only in-range events", async () => {
    // happy-path-session messages are at 2026-04-01T10:00:01–10:00:06Z
    // Confirmed: 2026-04-01T10:00:01Z = 1775037601s, ..06Z = 1775037606s
    // Other sessions are at 11:00, 12:00, 13:00 — well outside this window.

    const sinceTs = 1775037601; // 2026-04-01T10:00:01Z
    const untilTs = 1775037606; // 2026-04-01T10:00:06Z (covers the 6 happy-path messages)

    const { exitCode, events } = await runAdapter([
      "--since-ts",
      String(sinceTs),
      "--until-ts",
      String(untilTs),
    ]);

    expect(exitCode).toBe(0);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(13); // must be filtered, not all events

    for (const e of events) {
      const ev = e as Record<string, unknown>;
      expect(ev.ts as number).toBeGreaterThanOrEqual(sinceTs);
      expect(ev.ts as number).toBeLessThanOrEqual(untilTs);
    }
  });
});

// ---------------------------------------------------------------------------
// Test 3: Missing directory → exit 0, zero events
// ---------------------------------------------------------------------------

describe("openclaw adapter — missing directory", () => {
  test("nonexistent ENGRAM_OPENCLAW_PATH exits 0 with zero events", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", ADAPTER_PATH, "--since-ts", "0", "--until-ts", "9999999999"],
      env: {
        ...process.env,
        ENGRAM_OPENCLAW_PATH: "/tmp/engram-test-nonexistent-openclaw-dir-xyz",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(0);
    const lines = stdout.trim().split("\n").filter(Boolean);
    expect(lines.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Test 4: Invalid --since-ts → exit 1, non-empty stderr
// ---------------------------------------------------------------------------

describe("openclaw adapter — invalid --since-ts", () => {
  test("non-numeric --since-ts exits 1 with informative stderr", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", ADAPTER_PATH, "--since-ts", "abc"],
      env: { ...process.env, ENGRAM_OPENCLAW_PATH: FIXTURE_ROOT },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    await new Response(proc.stdout).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(1);
    expect(stderr.trim().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Test 5: Anti-regression — since-contract.test.ts must still pass
// (Handled by running both test files in CI; this guard file just documents it.)
// ---------------------------------------------------------------------------
