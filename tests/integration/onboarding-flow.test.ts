// End-to-end integration test for the full onboarding flow.
//
// Each test spawns `bun src/cli/index.ts ...` as a subprocess with env vars
// pointing at a fresh tmp sandbox dir, so no state leaks between tests and
// the developer's real ~/.engram/ is never touched.

import { describe, it, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function mkSandbox(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-integ-"));
  mkdirSync(join(d, ".engram"), { recursive: true });
  return d;
}

function run(sandbox: string, args: string[], extraEnv: Record<string, string> = {}): RunResult {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: sandbox,
    ENGRAM_CONFIG: join(sandbox, ".engram", "config.json"),
    ENGRAM_DB: join(sandbox, ".engram", "engram.db"),
    ENGRAM_LOCKFILE: join(sandbox, ".engram", "daemon.lock"),
    ENGRAM_GMAIL_CREDS: join(sandbox, ".engram", "gmail.creds.json"),
    ENGRAM_CALENDAR_CREDS: join(sandbox, ".engram", "calendar.creds.json"),
    ...extraEnv,
  };
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI, ...args],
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

// ---------------------------------------------------------------------------
// 1. Fresh sandbox — doctor shows all sources as not configured, no daemon
// ---------------------------------------------------------------------------

describe("step 1: fresh sandbox — engram doctor --json", () => {
  it("all sources show installed correctly, no daemon running", () => {
    const sandbox = mkSandbox();
    const { stdout, exitCode } = run(sandbox, ["doctor", "--json"]);
    expect(exitCode).toBe(0);

    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data.daemon.running).toBe(false);

    const sources = j.data.sources;
    // Claude: installed=false (no ~/.claude dir in sandbox)
    expect(sources.claude.installed).toBe(false);
    // Git: always installed=true (no binary required), configured=false (no roots in empty config)
    expect(sources.git.installed).toBe(true);
    // Gmail/calendar: always installed=true (cloud service), configured=false (no creds)
    expect(sources.gmail.installed).toBe(true);
    expect(sources.gmail.configured).toBe(false);
    expect(sources.calendar.installed).toBe(true);
    expect(sources.calendar.configured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. connect claude with plugin present → ok:true + patched config
// ---------------------------------------------------------------------------

describe("step 2: engram connect claude --json with plugin installed", () => {
  it("returns ok:true, actions includes patched config", () => {
    const sandbox = mkSandbox();
    // Seed ~/.claude with installed plugin marker
    mkdirSync(join(sandbox, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(sandbox, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify([{ name: "engram" }]),
    );

    const { stdout, exitCode } = run(sandbox, ["connect", "claude", "--json"]);
    expect(exitCode).toBe(0);

    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data.actions).toContain("patched config");
  });
});

// ---------------------------------------------------------------------------
// 3. After connect claude → doctor shows claude configured:true
// ---------------------------------------------------------------------------

describe("step 3: doctor after connect claude", () => {
  it("claude shows configured:true", () => {
    const sandbox = mkSandbox();
    mkdirSync(join(sandbox, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(sandbox, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify([{ name: "engram" }]),
    );

    run(sandbox, ["connect", "claude", "--json"]);

    const { stdout, exitCode } = run(sandbox, ["doctor", "--json"]);
    expect(exitCode).toBe(0);
    const j = JSON.parse(stdout.trim());
    expect(j.data.sources.claude.configured).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. connect git --discover with fake repos → candidates returned
// ---------------------------------------------------------------------------

describe("step 4: engram connect git --discover --json", () => {
  it("returns discovery payload containing planted fake repo", () => {
    const sandbox = mkSandbox();
    // Plant a fake repo
    const repoDir = join(sandbox, "Desktop", "Projects", "myapp");
    mkdirSync(join(repoDir, ".git"), { recursive: true });

    const { stdout, exitCode } = run(sandbox, ["connect", "git", "--discover", "--json"]);
    expect(exitCode).toBe(0);

    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data.source).toBe("git");
    const inner = JSON.parse(j.data.message);
    expect(Array.isArray(inner.discovery)).toBe(true);
    const allRepos = inner.discovery.flatMap((d: any) => d.repos);
    expect(allRepos).toContain(repoDir);
  });
});

// ---------------------------------------------------------------------------
// 5. connect git --roots=<path> → config patched
// ---------------------------------------------------------------------------

describe("step 5: engram connect git --roots=<path> --json", () => {
  it("patches config with the given roots", () => {
    const sandbox = mkSandbox();
    const repoDir = join(sandbox, "projects", "foo");
    mkdirSync(repoDir, { recursive: true });

    const { stdout, exitCode } = run(sandbox, ["connect", "git", `--roots=${repoDir}`, "--json"]);
    expect(exitCode).toBe(0);

    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data.actions).toContain("patched config");
  });
});

// ---------------------------------------------------------------------------
// 6. Bare `engram` before any connect → ONBOARDING text
// ---------------------------------------------------------------------------

describe("step 6: bare engram before connect", () => {
  it("stdout contains the ONBOARDING guide banner", () => {
    const sandbox = mkSandbox();
    // No sentinel file → fresh user. The fresh-machine arm is unchanged by the
    // agent-UX redesign; it still prints ONBOARDING_TEXT pre-DB. (The banner is
    // the current onboarding doc heading.)
    const { stdout, exitCode } = run(sandbox, []);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("# engram — INSTALL & ONBOARDING GUIDE");
  });
});

// ---------------------------------------------------------------------------
// 7. Bare `engram` after first connect → today's tree (returning user)
// ---------------------------------------------------------------------------

describe("step 7: bare engram after first connect", () => {
  it("renders today's tree, not SKILL/ONBOARDING (sentinel written by connect)", () => {
    const sandbox = mkSandbox();
    // Connect gmail — it writes the .onboarded sentinel on success
    mkdirSync(join(sandbox, ".engram"), { recursive: true });
    writeFileSync(join(sandbox, ".engram", "gmail.creds.json"), "{}");

    run(sandbox, ["connect", "gmail", "--json"]);

    const { stdout, exitCode } = run(sandbox, []);
    expect(exitCode).toBe(0);
    // CONTRACT CHANGE (agent-UX redesign): a returning user's bare `engram` now
    // renders today's date-coord tree (TEXT) instead of dumping SKILL_TEXT. The
    // sandbox DB is empty, so the tree read shows the nearest-available / not-yet-
    // narrated framing — never the SKILL frontmatter or the onboarding banner.
    expect(stdout).not.toMatch(/name:\s*engram/);
    expect(stdout).not.toContain("# engram — INSTALL & ONBOARDING GUIDE");
    expect(stdout.toLowerCase()).toMatch(/nearest available|you are here|not found/);
  });
});
