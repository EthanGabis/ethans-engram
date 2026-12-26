import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../../src/db";
import { runDoctor } from "../../src/cli/commands/doctor";
import type { DoctorData } from "../../src/cli/commands/doctor";

const scratchDirs: string[] = [];

function makeScratch(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-doctor-test-"));
  scratchDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
});

function makeHome(scratch: string): string {
  const home = join(scratch, "home");
  mkdirSync(home, { recursive: true });
  return home;
}

function makeDb(scratch: string): string {
  const dbDir = join(scratch, ".engram");
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, "engram.db");
  const db = openDb(dbPath);
  db.close();
  return dbPath;
}

function makeConfig(scratch: string, overrides: Record<string, unknown> = {}): string {
  const cfgDir = join(scratch, ".engram");
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "config.json");
  const base = {
    user: { emails: [], timezone: "UTC" },
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {},
    ...overrides,
  };
  writeFileSync(cfgPath, JSON.stringify(base));
  return cfgPath;
}

function captureOutput(fn: () => void): { stdout: string; stderr: string } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: any) => { outChunks.push(String(chunk)); return true; };
  process.stderr.write = (chunk: any) => { errChunks.push(String(chunk)); return true; };
  try {
    fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: outChunks.join(""), stderr: errChunks.join("") };
}

// ---------------------------------------------------------------------------
// 1. Fresh install: all sources not installed / configured → all ✗ in pretty
// ---------------------------------------------------------------------------
describe("doctor — fresh install (all sources missing)", () => {
  it("pretty: shows all ✗ for missing sources", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).toContain("daemon: ✗ stopped");
    // All sources with no installation show ✗
    expect(stdout).toMatch(/✗.*not installed|auth missing/);
  });

  it("json: all sources show installed:false or configured:false", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    const data: DoctorData = parsed.data;
    expect(data.daemon.running).toBe(false);
    // claude: needs ~/.claude dir to be installed
    expect(data.sources.claude.installed).toBe(false);
    expect(data.sources.openclaw.installed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 1b. Fresh install — NO config.json at all (the real "empty home dir" case).
// Covers the full Phase 0+1+3 pipeline: detectors honor `connected: true`,
// migration doesn't run on a missing file, daemon strict-gates on the flag.
// All 6 sources must show configured: false.
// ---------------------------------------------------------------------------
describe("doctor — fresh install (no config.json)", () => {
  it("json: all 6 sources show configured: false when no config file exists", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const lockPath = join(scratch, "daemon.lock");
    // Point ENGRAM_CONFIG at a non-existent path so loadConfig falls back to
    // DEFAULT_CONFIG (no `connected` flags anywhere).
    const cfgPath = join(scratch, ".engram", "config.json");
    expect(existsSync(cfgPath)).toBe(false);

    process.env.ENGRAM_CONFIG = cfgPath;
    // Force gmail/calendar creds to scratch so the dev machine's real creds
    // don't leak into the test result.
    process.env.ENGRAM_GMAIL_CREDS = join(scratch, "gmail.creds.json");
    process.env.ENGRAM_CALENDAR_CREDS = join(scratch, "calendar.creds.json");

    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));

    delete process.env.ENGRAM_CONFIG;
    delete process.env.ENGRAM_GMAIL_CREDS;
    delete process.env.ENGRAM_CALENDAR_CREDS;

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    const data: DoctorData = parsed.data;

    // All 6 sources must be configured: false on a truly fresh install.
    // This is the regression that motivated the connected-semantic fix:
    // pre-fix, claude/codex/openclaw/git would all show configured: true
    // because DEFAULT_CONFIG auto-fills paths.
    for (const name of ["claude", "codex", "openclaw", "git", "gmail", "calendar"] as const) {
      expect(data.sources[name].configured).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Fully connected: seeded config + all dirs present → all ✓
// ---------------------------------------------------------------------------
describe("doctor — fully connected", () => {
  it("json: all sources show installed:true + configured:true, no auth problems", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);

    // Create all prerequisite dirs under home
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    mkdirSync(join(home, ".engram"), { recursive: true });

    // Gmail + calendar creds
    const gmailCreds = join(home, ".engram", "gmail.creds.json");
    const calCreds = join(home, ".engram", "calendar.creds.json");
    writeFileSync(gmailCreds, JSON.stringify({ user: "u@example.com", app_password: "x" }));
    writeFileSync(calCreds, JSON.stringify({ ical_url: "https://example.com/cal.ics" }));

    // openclaw on PATH: we can't easily put a real binary, so just check the DB/configured path
    const gitRoot = join(home, "projects");
    mkdirSync(gitRoot, { recursive: true });

    const cfgPath = makeConfig(scratch, {
      sources: {
        claude: { path: join(home, ".claude", "projects") },
        codex: { path: join(home, ".codex") },
        git: { roots: [gitRoot] },
        openclaw: { path: join(home, ".openclaw", "agents") },
      },
    });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_GMAIL_CREDS = gmailCreds;
    process.env.ENGRAM_CALENDAR_CREDS = calCreds;

    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));

    delete process.env.ENGRAM_CONFIG;
    delete process.env.ENGRAM_GMAIL_CREDS;
    delete process.env.ENGRAM_CALENDAR_CREDS;

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    const data: DoctorData = parsed.data;

    // claude: installed (dir exists), configured (path set)
    expect(data.sources.claude.installed).toBe(true);
    expect(data.sources.claude.configured).toBe(true);
    // git: always installed:true, configured when roots present
    expect(data.sources.git.installed).toBe(true);
    expect(data.sources.git.configured).toBe(true);
    // gmail: installed:true, auth:true (creds file present)
    expect(data.sources.gmail.installed).toBe(true);
    expect(data.sources.gmail.auth).toBe(true);
    // calendar: same
    expect(data.sources.calendar.installed).toBe(true);
    expect(data.sources.calendar.auth).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Mixed: some configured + fresh, some not → correct symbols in pretty
// ---------------------------------------------------------------------------
describe("doctor — mixed state", () => {
  it("pretty: configured sources show ✓, unconfigured show ✗ or ⏳", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);

    // Only claude dir present, no gmail creds
    mkdirSync(join(home, ".claude"), { recursive: true });

    const cfgPath = makeConfig(scratch, {
      sources: {
        claude: { path: join(home, ".claude", "projects") },
      },
    });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    // claude should be ✓ (installed + configured)
    expect(stdout).toContain("✓");
    // gmail: installed (always true) but no creds → ✗ auth missing
    expect(stdout).toMatch(/gmail.*✗|✗.*gmail/);
    expect(stdout).toContain("auth missing");
  });
});

// ---------------------------------------------------------------------------
// 3b. Auth-source UX copy: gmail/calendar with missing creds
// ---------------------------------------------------------------------------
describe("doctor — auth-source UX copy", () => {
  it("gmail with creds missing → shows auth missing + engram auth gmail", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    delete process.env.ENGRAM_GMAIL_CREDS;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).toContain("auth missing");
    expect(stdout).toContain("engram auth gmail");
    expect(stdout).not.toContain("plugin not yet detected");
  });

  it("calendar with creds missing → shows auth missing + engram auth calendar", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    delete process.env.ENGRAM_CALENDAR_CREDS;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).toContain("auth missing");
    expect(stdout).toContain("engram auth calendar");
    expect(stdout).not.toContain("plugin not yet detected");
  });

  it("claude installed but not configured → shows not yet connected, not plugin not yet detected", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    // claude dir installed but no path in config sources
    mkdirSync(join(home, ".claude"), { recursive: true });
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).not.toContain("plugin not yet detected");
    expect(stdout).toContain("not yet connected");
  });

  it("codex installed but not configured → shows engram connect codex", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    // codex dir installed but no path in config sources
    mkdirSync(join(home, ".codex"), { recursive: true });
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).toContain("engram connect codex");
    expect(stdout).not.toContain("installed, not yet connected");
  });

  it("openclaw installed but not configured → shows engram connect openclaw", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    // openclaw dir installed but no path in config sources
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    const cfgPath = makeConfig(scratch, { sources: {} });
    const lockPath = join(scratch, "daemon.lock");

    // Detection also needs an openclaw program on PATH.
    writeFileSync(join(scratch, "openclaw"), "");
    const realPath = process.env.PATH;
    process.env.PATH = scratch;

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;
    process.env.PATH = realPath;

    expect(stdout).toContain("engram connect openclaw");
    expect(stdout).not.toContain("installed, not yet connected");
  });
});

// ---------------------------------------------------------------------------
// 4. JSON envelope shape validation
// ---------------------------------------------------------------------------
describe("doctor — json envelope", () => {
  it("has { ok: true, data: { daemon, sources } } structure", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch);
    const lockPath = join(scratch, "daemon.lock");

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed).toHaveProperty("ok", true);
    expect(parsed).toHaveProperty("data");
    expect(parsed.data).toHaveProperty("daemon");
    expect(parsed.data).toHaveProperty("sources");
    expect(typeof parsed.data.daemon.running).toBe("boolean");
    // All 6 sources present
    for (const name of ["claude", "codex", "openclaw", "git", "gmail", "calendar"]) {
      expect(parsed.data.sources).toHaveProperty(name);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. JSON on internal error → { ok: false, error }
// ---------------------------------------------------------------------------
describe("doctor — json error envelope", () => {
  it("returns { ok: false, error } when config is corrupt JSON", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgDir = join(scratch, ".engram");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");
    writeFileSync(cfgPath, "{ not valid json !!!");
    const lockPath = join(scratch, "daemon.lock");

    // loadConfig catches bad JSON and falls back to defaults — so to trigger
    // a real error we point dbPath to a directory (openDb will fail).
    const badDbPath = cfgDir; // is a directory, not a file

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() =>
      runDoctor({ json: true, _home: home, _dbPath: badDbPath, _lockPath: lockPath })
    );
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(false);
    expect(typeof parsed.error).toBe("string");
    expect(parsed.error.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Daemon status: running vs stopped
// ---------------------------------------------------------------------------
describe("doctor — daemon status", () => {
  it("daemon: running=false when no lockfile", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch);
    const lockPath = join(scratch, "daemon.lock"); // does not exist

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed.data.daemon.running).toBe(false);
  });

  it("daemon: running=false for stale lockfile (dead PID)", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch);
    const lockPath = join(scratch, "daemon.lock");
    writeFileSync(lockPath, "999999"); // PID almost certainly dead

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed.data.daemon.running).toBe(false);
  });

  it("daemon: running=true for live PID (own process)", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch);
    const lockPath = join(scratch, "daemon.lock");
    writeFileSync(lockPath, String(process.pid)); // self — definitely alive

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ json: true, _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    const parsed = JSON.parse(stdout);
    expect(parsed.data.daemon.running).toBe(true);
    expect(parsed.data.daemon.pid).toBe(process.pid);
  });

  it("pretty: shows ✓ running with pid when daemon alive", () => {
    const scratch = makeScratch();
    const home = makeHome(scratch);
    const dbPath = makeDb(scratch);
    const cfgPath = makeConfig(scratch);
    const lockPath = join(scratch, "daemon.lock");
    writeFileSync(lockPath, String(process.pid));

    process.env.ENGRAM_CONFIG = cfgPath;
    const { stdout } = captureOutput(() => runDoctor({ _home: home, _dbPath: dbPath, _lockPath: lockPath }));
    delete process.env.ENGRAM_CONFIG;

    expect(stdout).toContain("✓ running");
    expect(stdout).toContain(`pid ${process.pid}`);
  });
});
