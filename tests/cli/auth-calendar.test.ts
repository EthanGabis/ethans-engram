import { test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, unlinkSync, writeFileSync, mkdirSync, statSync, readFileSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { CalendarCreds } from "../../src/cli/commands/auth";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

function runCli(home: string, args: string[]): { stdout: string; stderr: string; exitCode: number } {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    ENGRAM_DB: join(home, ".engram", "engram.db"),
    ENGRAM_CONFIG: join(home, ".engram", "config.json"),
    ENGRAM_LOCKFILE: join(home, ".engram", "daemon.lock"),
  };
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI_PATH, ...args],
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 0,
  };
}

const FAKE_URL = "https://calendar.google.com/calendar/ical/secret-token-abc123/basic.ics";

const VALID_ICAL = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//Test//EN
BEGIN:VEVENT
UID:event1@test
DTSTART:20260101T100000Z
DTEND:20260101T110000Z
SUMMARY:Test Meeting
END:VEVENT
END:VCALENDAR`;

const EMPTY_ICAL = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//Test//EN
END:VCALENDAR`;

const testCredsPath = join(tmpdir(), `engram-calendar-auth-test-${process.pid}.json`);

function cleanup() {
  if (existsSync(testCredsPath)) {
    try { unlinkSync(testCredsPath); } catch {}
  }
}

function writeCreds(creds: Partial<CalendarCreds>) {
  mkdirSync(dirname(testCredsPath), { recursive: true });
  writeFileSync(testCredsPath, JSON.stringify(creds), { mode: 0o600 });
}

beforeEach(() => {
  process.env.ENGRAM_CALENDAR_CREDS = testCredsPath;
  cleanup();
});

afterEach(() => {
  cleanup();
  delete process.env.ENGRAM_CALENDAR_CREDS;
});

// Capture stdout/stderr during a function call
async function capture(fn: () => Promise<unknown>): Promise<{ stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array, ...args: any[]) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return origStdoutWrite(chunk, ...args);
  };
  process.stderr.write = (chunk: string | Uint8Array, ...args: any[]) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return origStderrWrite(chunk, ...args);
  };

  try {
    await fn();
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }

  return { stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
}

function makeFetch(status: number, body: string, delay?: number) {
  return async (_url: string, _init?: RequestInit): Promise<Response> => {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return new Response(body, { status });
  };
}

function answers(vals: string[]) {
  let i = 0;
  return async (_q: string, defaultVal?: string) => vals[i++] ?? defaultVal ?? "";
}

// 1. Valid URL + non-empty iCal → success, creds written mode 0600
test("auth calendar — valid URL writes creds file at mode 0600", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const result = await runAuthCalendar({
    promptFn: answers([FAKE_URL]),
    fetchFn: makeFetch(200, VALID_ICAL),
  });

  expect(result.ok).toBe(true);
  expect(existsSync(testCredsPath)).toBe(true);
  expect(result.eventCount).toBe(1);

  const mode = statSync(testCredsPath).mode & 0o777;
  expect(mode).toBe(0o600);

  const creds: CalendarCreds = JSON.parse(readFileSync(testCredsPath, "utf-8"));
  expect(creds.ical_url).toBe(FAKE_URL);
  expect(typeof creds.created_at).toBe("number");
  expect(typeof creds.last_verified_at).toBe("number");
});

// 2. 404 URL → error, creds NOT written
test("auth calendar — 404 response does not write creds", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const result = await runAuthCalendar({
    promptFn: answers([FAKE_URL]),
    fetchFn: makeFetch(404, "Not Found"),
  });

  expect(result.ok).toBe(false);
  expect(existsSync(testCredsPath)).toBe(false);
  expect(result.error).toContain("404");
});

// 3. Timeout URL → error, creds NOT written
test("auth calendar — timeout does not write creds", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  // Simulate AbortError (timeout)
  const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
    const err = new Error("fetch timed out");
    err.name = "TimeoutError";
    throw err;
  };

  const result = await runAuthCalendar({
    promptFn: answers([FAKE_URL]),
    fetchFn,
  });

  expect(result.ok).toBe(false);
  expect(existsSync(testCredsPath)).toBe(false);
});

// 4. Non-iCal response (no VEVENTs) → error, creds NOT written
test("auth calendar — empty iCal (no VEVENTs) does not write creds", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const result = await runAuthCalendar({
    promptFn: answers([FAKE_URL]),
    fetchFn: makeFetch(200, EMPTY_ICAL),
  });

  expect(result.ok).toBe(false);
  expect(existsSync(testCredsPath)).toBe(false);
  expect(result.error).toContain("no VEVENT");
});

test("auth calendar — HTML response (no VEVENTs) does not write creds", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const result = await runAuthCalendar({
    promptFn: answers([FAKE_URL]),
    fetchFn: makeFetch(200, "<html><body>Not a calendar</body></html>"),
  });

  expect(result.ok).toBe(false);
  expect(existsSync(testCredsPath)).toBe(false);
});

// 5. URL never appears in stdout/stderr on success OR failure
test("auth calendar — URL never appears in stdout/stderr on success", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const { stdout, stderr } = await capture(() =>
    runAuthCalendar({
      promptFn: answers([FAKE_URL]),
      fetchFn: makeFetch(200, VALID_ICAL),
    }),
  );

  expect(stdout).not.toContain(FAKE_URL);
  expect(stderr).not.toContain(FAKE_URL);
  // Should not contain the secret token portion either
  expect(stdout).not.toContain("secret-token-abc123");
  expect(stderr).not.toContain("secret-token-abc123");
});

test("auth calendar — URL never appears in stdout/stderr on failure", async () => {
  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const { stdout, stderr } = await capture(() =>
    runAuthCalendar({
      promptFn: answers([FAKE_URL]),
      fetchFn: makeFetch(404, "Not Found"),
    }),
  );

  expect(stdout).not.toContain(FAKE_URL);
  expect(stderr).not.toContain(FAKE_URL);
  expect(stdout).not.toContain("secret-token-abc123");
  expect(stderr).not.toContain("secret-token-abc123");
});

// 6. Existing creds + user declines replace → no-op, original preserved
test("auth calendar — existing creds, user declines replace, original preserved", async () => {
  const original: CalendarCreds = {
    ical_url: "https://calendar.google.com/calendar/ical/original/basic.ics",
    created_at: 1000,
    last_verified_at: 1000,
  };
  writeCreds(original);

  const { runAuthCalendar } = await import("../../src/cli/commands/auth");

  const result = await runAuthCalendar({
    promptFn: answers(["N"]), // declines replacement
    fetchFn: makeFetch(200, VALID_ICAL),
  });

  expect(result.ok).toBe(true);
  const preserved: CalendarCreds = JSON.parse(readFileSync(testCredsPath, "utf-8"));
  expect(preserved.ical_url).toBe(original.ical_url);
  expect(preserved.created_at).toBe(original.created_at);
});

// 7. ENGRAM_CALENDAR_CREDS env override respected
test("auth calendar — ENGRAM_CALENDAR_CREDS env override is respected", async () => {
  const customPath = join(tmpdir(), `engram-cal-custom-${process.pid}.json`);
  process.env.ENGRAM_CALENDAR_CREDS = customPath;

  try {
    const { runAuthCalendar } = await import("../../src/cli/commands/auth");

    const result = await runAuthCalendar({
      promptFn: answers([FAKE_URL]),
      fetchFn: makeFetch(200, VALID_ICAL),
    });

    expect(result.ok).toBe(true);
    expect(result.path).toBe(customPath);
    expect(existsSync(customPath)).toBe(true);
  } finally {
    if (existsSync(customPath)) unlinkSync(customPath);
    process.env.ENGRAM_CALENDAR_CREDS = testCredsPath;
  }
});

// 8. engram auth calendar --help → prints help text, does NOT block on stdin
test("engram auth calendar --help → prints calendar help, exits 0, does not block on stdin", () => {
  const home = mkdtempSync(join(tmpdir(), "engram-auth-calendar-help-"));
  const { stdout, exitCode } = runCli(home, ["auth", "calendar", "--help"]);
  expect(exitCode).toBe(0);
  // Must show the calendar-specific usage line
  expect(stdout).toContain("engram auth calendar");
  expect(stdout).toContain("calendar.creds.json");
  // Must NOT show SKILL.md frontmatter (would indicate wrong path)
  expect(stdout).not.toContain("description: The user's personal memory system");
});
