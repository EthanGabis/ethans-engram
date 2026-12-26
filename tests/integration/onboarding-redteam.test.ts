// Adversarial red-team scenarios for engram connect/auth onboarding.
//
// Each test runs in a fully sandboxed tmpdir HOME so nothing touches the
// developer's real ~/.engram, ~/.claude, etc. All env vars that reference
// home-relative paths are overridden per-test.

import { describe, it, expect, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

const sandboxes: string[] = [];

function mkSandbox(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-redteam-"));
  sandboxes.push(d);
  return d;
}

function sandboxEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    HOME: home,
    ENGRAM_CONFIG: join(home, ".engram", "config.json"),
    ENGRAM_DB: join(home, ".engram", "engram.db"),
    ENGRAM_LOCKFILE: join(home, ".engram", "daemon.lock"),
    ENGRAM_GMAIL_CREDS: join(home, ".engram", "gmail.creds.json"),
    ENGRAM_CALENDAR_CREDS: join(home, ".engram", "calendar.creds.json"),
    ...extra,
  };
}

function runCli(
  home: string,
  args: string[],
  opts: { stdin?: string; extraEnv?: Record<string, string> } = {},
): { stdout: string; stderr: string; exitCode: number } {
  const env = sandboxEnv(home, opts.extraEnv ?? {});
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI_PATH, ...args],
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin !== undefined ? Buffer.from(opts.stdin) : "inherit",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 0,
  };
}

afterEach(() => {
  for (const d of sandboxes.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// ---------------------------------------------------------------------------
// 1. engram connect claude — no ~/.claude directory
// ---------------------------------------------------------------------------
describe("red-team: connect claude — ~/.claude missing", () => {
  it("reports ok:false and mentions 'not installed', exits 2", () => {
    const home = mkSandbox();
    // Deliberately do NOT create ~/.claude in the sandbox.
    const { stdout, exitCode } = runCli(home, ["connect", "claude", "--json"]);
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    // The error or message should indicate Claude is not present/installed.
    const combined = (j.data?.message ?? "") + (j.data?.error ?? "");
    expect(combined.toLowerCase()).toMatch(/not detected|not installed|no.*\.claude|claude code/i);
  });
});

// ---------------------------------------------------------------------------
// 2. engram connect gmail — no creds file
// ---------------------------------------------------------------------------
describe("red-team: connect gmail — no creds", () => {
  it("reports ok:false, mentions 'engram auth gmail', exits 2", () => {
    const home = mkSandbox();
    // No gmail.creds.json present — ENGRAM_GMAIL_CREDS already points to the
    // sandbox path via sandboxEnv and that file doesn't exist.
    const { stdout, exitCode } = runCli(home, ["connect", "gmail", "--json"]);
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    const combined = (j.data?.message ?? "") + (j.data?.error ?? "");
    expect(combined).toContain("engram auth gmail");
  });
});

// ---------------------------------------------------------------------------
// 3. engram auth calendar — bad URL (404 / DNS failure)
// ---------------------------------------------------------------------------
describe("red-team: auth calendar — bad URL", () => {
  it("exits 1, stderr shows error with URL redacted, creds file NOT created", () => {
    const home = mkSandbox();
    const badUrl = "https://nonexistent.invalid/cal.ics";
    // Feed the URL as stdin to the interactive prompt.
    const { stderr, exitCode } = runCli(home, ["auth", "calendar"], {
      stdin: `${badUrl}\n`,
    });
    expect(exitCode).toBe(1);
    // Stderr must not contain the raw URL — it should be redacted.
    expect(stderr).not.toContain(badUrl);
    // creds file must NOT have been written.
    const credsFile = join(home, ".engram", "calendar.creds.json");
    expect(existsSync(credsFile)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. engram connect git — no args (help path)
// ---------------------------------------------------------------------------
describe("red-team: connect git — no args", () => {
  it("exits 0, stdout contains help text, no config written", () => {
    const home = mkSandbox();
    const { stdout, exitCode } = runCli(home, ["connect", "git"]);
    expect(exitCode).toBe(0);
    // Help text should mention how to use --discover or --roots.
    expect(stdout).toMatch(/--discover|--roots/);
    // Config file must not have been created.
    const configFile = join(home, ".engram", "config.json");
    expect(existsSync(configFile)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. engram connect git --roots=/nonexistent/path
// ---------------------------------------------------------------------------
describe("red-team: connect git — nonexistent root path", () => {
  it("reports ok:false, mentions path validation, exits 2, config NOT written", () => {
    const home = mkSandbox();
    const badPath = "/nonexistent/totally-fake-path-engram-redteam";
    const { stdout, exitCode } = runCli(home, [
      "connect", "git", `--roots=${badPath}`, "--json",
    ]);
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    const combined = (j.data?.message ?? "") + (j.data?.error ?? "");
    // Should explain the path is invalid/doesn't exist.
    expect(combined.toLowerCase()).toMatch(/invalid|must be existing|bad roots/);
    // Config file must not have been written.
    const configFile = join(home, ".engram", "config.json");
    expect(existsSync(configFile)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Concurrent connect git race — two processes with different roots
// ---------------------------------------------------------------------------
describe("red-team: concurrent connect git — race condition", () => {
  it("both processes finish, final config is valid JSON (no partial/corrupt write)", async () => {
    const home = mkSandbox();
    // Create two real directories to use as roots.
    const pathA = join(home, "rootA");
    const pathB = join(home, "rootB");
    mkdirSync(pathA, { recursive: true });
    mkdirSync(pathB, { recursive: true });

    // Ensure the config dir exists so both processes can write.
    mkdirSync(join(home, ".engram"), { recursive: true });

    const env = sandboxEnv(home);

    // Spawn both processes in parallel (async, not spawnSync).
    const procA = Bun.spawn({
      cmd: ["bun", CLI_PATH, "connect", "git", `--roots=${pathA}`],
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const procB = Bun.spawn({
      cmd: ["bun", CLI_PATH, "connect", "git", `--roots=${pathB}`],
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    // Wait for both; we don't assert specific exit codes because the verify
    // step (git adapter) may fail in a headless test environment. The race
    // property being tested is that the config file is never left corrupted.
    await Promise.all([procA.exited, procB.exited]);

    // If a config was written (verify succeeded for at least one process),
    // it must be valid JSON. If verify rolled back both writes, the file
    // may not exist — that is also acceptable.
    const configFile = join(home, ".engram", "config.json");
    if (existsSync(configFile)) {
      const text = await Bun.file(configFile).text();
      // Must parse without throwing — no partial/corrupt write.
      let parsed: unknown;
      expect(() => { parsed = JSON.parse(text); }).not.toThrow();
      // Must be an object (not a primitive or null).
      expect(parsed !== null && typeof parsed === "object").toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 7. engram connect openclaw — binary missing from PATH
// ---------------------------------------------------------------------------
describe("red-team: connect openclaw — binary missing from PATH", () => {
  it("reports ok:false, config NOT patched, hook dir NOT created", () => {
    const home = mkSandbox();
    // Seed ~/.openclaw dir to pass the directory check, but build a PATH
    // that contains bun (needed to run the CLI) but NOT an `openclaw` binary.
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    const bunDir = join(home, "bin-bun");
    mkdirSync(bunDir, { recursive: true });
    // Symlink bun into the fake bin dir.
    const bunBin = Bun.which("bun") ?? "bun";
    try {
      Bun.spawnSync({ cmd: ["ln", "-s", bunBin, join(bunDir, "bun")], stdout: "pipe", stderr: "pipe" });
    } catch {
      // If symlink fails, fall back to the real PATH (test will still work
      // because openclaw won't be present regardless).
    }

    const { stdout, exitCode } = runCli(home, ["connect", "openclaw", "--json"], {
      extraEnv: { PATH: bunDir },
    });
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);

    // Config must not have been patched.
    const configFile = join(home, ".engram", "config.json");
    if (existsSync(configFile)) {
      const cfg = JSON.parse(readFileSync(configFile, "utf-8")) as Record<string, unknown>;
      const sources = cfg?.sources as Record<string, unknown> | undefined;
      const openclaw = sources?.openclaw as Record<string, unknown> | undefined;
      expect(openclaw?.path).toBeUndefined();
    }

    // Hook directory must not have been created.
    const hookDir = join(home, ".openclaw", "hooks", "engram-snapshot");
    expect(existsSync(hookDir)).toBe(false);
  });
});
