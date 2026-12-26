// Tests for `engram catchup` command.
//
// Drives `bun src/cli/index.ts catchup ...` as a subprocess. Tests cover:
//   1. --days 30 → exit 0, stdout includes command
//   2. --days 30 --json → valid JSON envelope
//   3. --days 0 → exit 2, error mentions valid range
//   4. --days 999 → exit 2, error
//   5. --days abc → exit 2, error
//   6. interactive happy path: pipe "30\n" → exit 0, prints command
//   7. interactive default (empty input): pipe "\n" → uses 30
//   8. non-TTY invalid input: rejects, exit 2 (no retry/no silent default)
//   9. TTY-faked driver: blank-after-invalid bails to default (no infinite loop)
//  10. whitespace consistency between --days flag and interactive prompt

import { describe, it, expect } from "bun:test";
import { resolve } from "node:path";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run the CLI synchronously (no stdin — for flag-mode tests). */
function runCli(args: string[]): RunResult {
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI_PATH, ...args],
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
    // No stdin needed for flag-mode tests.
    stdin: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 0,
  };
}

/** Run the CLI with piped stdin bytes (for interactive tests). */
async function runCliWithStdin(args: string[], stdinData: string): Promise<RunResult> {
  const proc = Bun.spawn({
    cmd: ["bun", CLI_PATH, ...args],
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "pipe",
  });

  // Write stdin and close it (Bun FileSink API).
  proc.stdin.write(stdinData);
  proc.stdin.end();

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode: exitCode ?? 0 };
}

// ---------------------------------------------------------------------------
// 1. --days 30 → exit 0, stdout includes command
// ---------------------------------------------------------------------------
describe("catchup: --days 30 (flag mode)", () => {
  it("exits 0 and prints engram daemon --catchup 30", () => {
    const { stdout, exitCode } = runCli(["catchup", "--days", "30"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("stdout includes catchup window confirmation", () => {
    const { stdout, exitCode } = runCli(["catchup", "--days", "30"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Catchup window: 30 days");
  });
});

// ---------------------------------------------------------------------------
// 2. --days 30 --json → valid JSON envelope { ok: true, data: { days, command } }
// ---------------------------------------------------------------------------
describe("catchup: --days 30 --json", () => {
  it("emits valid JSON envelope", () => {
    const { stdout, exitCode } = runCli(["catchup", "--days", "30", "--json"]);
    expect(exitCode).toBe(0);
    let parsed: any;
    expect(() => { parsed = JSON.parse(stdout.trim()); }).not.toThrow();
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toBeDefined();
    expect(parsed.data.days).toBe(30);
    expect(typeof parsed.data.command).toBe("string");
    expect(parsed.data.command).toBe("engram daemon --catchup 30");
  });
});

// ---------------------------------------------------------------------------
// 3. --days 0 → exit 2, error mentions valid range
// ---------------------------------------------------------------------------
describe("catchup: --days 0 (out of range low)", () => {
  it("exits 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "0"]);
    expect(exitCode).toBe(2);
  });

  it("stderr mentions range", () => {
    const { stderr } = runCli(["catchup", "--days", "0"]);
    expect(stderr.toLowerCase()).toMatch(/range|between|1.*365/);
  });
});

// ---------------------------------------------------------------------------
// 4. --days 999 → exit 2, error
// ---------------------------------------------------------------------------
describe("catchup: --days 999 (out of range high)", () => {
  it("exits 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "999"]);
    expect(exitCode).toBe(2);
  });

  it("stderr mentions range", () => {
    const { stderr } = runCli(["catchup", "--days", "999"]);
    expect(stderr.toLowerCase()).toMatch(/range|between|1.*365/);
  });
});

// ---------------------------------------------------------------------------
// 5. --days abc → exit 2, error
// ---------------------------------------------------------------------------
describe("catchup: --days abc (non-numeric)", () => {
  it("exits 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "abc"]);
    expect(exitCode).toBe(2);
  });

  it("output contains error text", () => {
    const { stdout, stderr } = runCli(["catchup", "--days", "abc"]);
    // CLI emits JSON envelope to stdout when not a TTY (test harness),
    // pretty error to stderr when interactive. Either is acceptable;
    // we just need *some* error surface for the user.
    const combined = stdout + stderr;
    expect(combined.length).toBeGreaterThan(0);
    expect(combined.toLowerCase()).toMatch(/days|number|invalid/);
  });
});

// ---------------------------------------------------------------------------
// 5b. parseInt-truncation guards: "1.5", "30days", "-1", " 30 " trimmed-but-still-bogus
// All must reject — parseInt would silently truncate.
// ---------------------------------------------------------------------------
describe("catchup: --days strict numeric validation", () => {
  it("--days 1.5 → exit 2 (parseInt would truncate to 1)", () => {
    const { exitCode } = runCli(["catchup", "--days", "1.5"]);
    expect(exitCode).toBe(2);
  });

  it("--days 30days → exit 2 (parseInt would truncate to 30)", () => {
    const { exitCode } = runCli(["catchup", "--days", "30days"]);
    expect(exitCode).toBe(2);
  });

  it("--days -1 → exit 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "-1"]);
    expect(exitCode).toBe(2);
  });

  it("--days 30 → exit 0 (whole number is fine)", () => {
    const { exitCode } = runCli(["catchup", "--days", "30"]);
    expect(exitCode).toBe(0);
  });

  it("--days 1 → exit 0 (lower bound)", () => {
    const { exitCode } = runCli(["catchup", "--days", "1"]);
    expect(exitCode).toBe(0);
  });

  it("--days 365 → exit 0 (upper bound)", () => {
    const { exitCode } = runCli(["catchup", "--days", "365"]);
    expect(exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Interactive happy path: pipe "30\n" → exit 0, prints command
// ---------------------------------------------------------------------------
describe("catchup: interactive happy path", () => {
  it("pipe '30\\n' → exit 0, prints engram daemon --catchup 30", async () => {
    const { stdout, exitCode } = await runCliWithStdin(["catchup"], "30\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });
});

// ---------------------------------------------------------------------------
// 7. Interactive default (empty input): pipe "\n" → uses 30 (default)
// ---------------------------------------------------------------------------
describe("catchup: interactive default (empty input)", () => {
  it("pipe '\\n' → uses 30 as default", async () => {
    const { stdout, exitCode } = await runCliWithStdin(["catchup"], "\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });
});

// ---------------------------------------------------------------------------
// 8. Non-TTY mode + invalid input → exit 2 (no retry, no silent default).
// This guards the previous bug where piping "abc\n" looped on invalid input
// then accepted the next EOF as "user wants the default 30-day catchup," so
// scripts feeding garbage would silently get a 30-day backfill.
// ---------------------------------------------------------------------------
describe("catchup: non-TTY mode rejects invalid input (no retry, no default)", () => {
  it("pipe 'abc\\n' → exit 2", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "abc\n");
    expect(exitCode).toBe(2);
  });

  it("pipe '1.5\\n' → exit 2 (parseInt truncation guard)", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "1.5\n");
    expect(exitCode).toBe(2);
  });

  it("pipe '30days\\n' → exit 2 (parseInt truncation guard)", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "30days\n");
    expect(exitCode).toBe(2);
  });

  it("pipe '999\\n' → exit 2 (out-of-range)", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "999\n");
    expect(exitCode).toBe(2);
  });

  it("pipe 'abc\\n7\\n' → exit 2 (no retry, even with valid follow-up)", async () => {
    // Subtle: the OLD behaviour silently swallowed the bad first line, used 7.
    // The NEW behaviour rejects on the first bad line — refusing to use the
    // default and refusing to keep reading.
    const { exitCode } = await runCliWithStdin(["catchup"], "abc\n7\n");
    expect(exitCode).toBe(2);
  });

  it("non-TTY + invalid input writes a clear error to stderr", async () => {
    const { stderr } = await runCliWithStdin(["catchup"], "abc\n");
    expect(stderr.toLowerCase()).toMatch(/non-interactive|refusing|invalid/);
  });
});

// ---------------------------------------------------------------------------
// 9. TTY-faked driver: simulate interactive (TTY) mode behaviour for the
//    blank-after-invalid bug.
//
// Real TTYs are awkward to stand up in a subprocess (no node-pty in deps,
// `script(1)` is fiddly). Instead we spawn a small bun driver that forcibly
// sets `process.stdin.isTTY = true` BEFORE importing/calling `runCatchup`.
// stdin is still a pipe (so the test can feed bytes), but the catchup code
// only checks the `isTTY` flag — it never asks the kernel — so this matches
// the production TTY codepath exactly.
//
// Bug being guarded: TTY mode + invalid input + blank follow-up used to loop
// forever. The fix returns DEFAULT_DAYS on blank input regardless of attempt
// count.
// ---------------------------------------------------------------------------
const TTY_DRIVER = `
// @ts-nocheck
// Force the TTY-mode codepath even though stdin is a pipe in the test.
// runCatchup() reads process.stdin.isTTY synchronously when it starts, so
// flipping it before the import is sufficient.
Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
const { runCatchup } = await import(${JSON.stringify(resolve(import.meta.dir, "..", "..", "src", "cli", "commands", "catchup.ts"))});
await runCatchup({});
`;

async function runTtyDriver(stdinData: string): Promise<RunResult> {
  const proc = Bun.spawn({
    cmd: ["bun", "-e", TTY_DRIVER],
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "pipe",
  });
  proc.stdin.write(stdinData);
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode: exitCode ?? 0 };
}

describe("catchup: TTY mode (faked isTTY=true)", () => {
  it("fresh prompt + blank input → returns DEFAULT_DAYS (30)", async () => {
    const { stdout, exitCode } = await runTtyDriver("\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("fresh prompt + valid '7' → returns 7", async () => {
    const { stdout, exitCode } = await runTtyDriver("7\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 7");
  });

  it("invalid then valid (abc → 7) → returns 7 (retry loop works)", async () => {
    const { stdout, stderr, exitCode } = await runTtyDriver("abc\n7\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 7");
    // The retry path must surface an error to the user, not swallow it.
    expect(stderr.toLowerCase()).toMatch(/invalid|whole number|range/);
  });

  it("invalid then blank (abc → '') → returns DEFAULT_DAYS, does NOT loop", async () => {
    // Regression guard. Before the fix this test would hang because the
    // promptDays loop saw `firstAttempt === false` on the blank line and
    // re-prompted forever — eventually the test runner would time out.
    const { stdout, exitCode } = await runTtyDriver("abc\n\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("invalid then invalid then valid (abc → 1.5 → 14) → returns 14", async () => {
    // Multiple retries still work in TTY mode.
    const { stdout, exitCode } = await runTtyDriver("abc\n1.5\n14\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 14");
  });
});

// ---------------------------------------------------------------------------
// 10. Whitespace consistency between --days flag and interactive prompt.
//     Both must trim then validate. " 30 ", "\t30\n" accepted; "abc", "1.5",
//     "30days", "" rejected.
// ---------------------------------------------------------------------------
describe("catchup: --days flag whitespace handling (trim-then-validate)", () => {
  it("--days '30' → exit 0", () => {
    const { exitCode } = runCli(["catchup", "--days", "30"]);
    expect(exitCode).toBe(0);
  });

  it("--days ' 30 ' (spaces) → exit 0 (trimmed)", () => {
    const { stdout, exitCode } = runCli(["catchup", "--days", " 30 "]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("--days '\\t30\\n' (tab/newline) → exit 0 (trimmed)", () => {
    const { stdout, exitCode } = runCli(["catchup", "--days", "\t30\n"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("--days 'abc' → exit 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "abc"]);
    expect(exitCode).toBe(2);
  });

  it("--days '1.5' → exit 2 (rejected even with no whitespace)", () => {
    const { exitCode } = runCli(["catchup", "--days", "1.5"]);
    expect(exitCode).toBe(2);
  });

  it("--days '' (empty after trim) → exit 2", () => {
    const { exitCode } = runCli(["catchup", "--days", "   "]);
    expect(exitCode).toBe(2);
  });
});

describe("catchup: interactive prompt whitespace handling", () => {
  it("pipe ' 30 \\n' → exit 0 (trimmed), prints catchup 30", async () => {
    const { stdout, exitCode } = await runCliWithStdin(["catchup"], " 30 \n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("pipe '\\t30\\n' → exit 0 (trimmed), prints catchup 30", async () => {
    const { stdout, exitCode } = await runCliWithStdin(["catchup"], "\t30\n");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });

  it("pipe 'abc\\n' → exit 2 (non-TTY rejects; whitespace contract is the same)", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "abc\n");
    expect(exitCode).toBe(2);
  });

  it("pipe '1.5\\n' → exit 2", async () => {
    const { exitCode } = await runCliWithStdin(["catchup"], "1.5\n");
    expect(exitCode).toBe(2);
  });

  it("pipe '' (just EOF) → exit 0, uses default 30", async () => {
    // Empty input on a fresh prompt — fall through to default. Mirrors
    // bare `\n` semantics (both trim to empty).
    const { stdout, exitCode } = await runCliWithStdin(["catchup"], "");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram daemon --catchup 30");
  });
});
