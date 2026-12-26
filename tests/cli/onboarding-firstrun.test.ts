// First-run onboarding + Phase-1 dispatch wiring (doctor/connect/auth-calendar).
//
// Drives `bun src/cli/index.ts ...` as a subprocess with a fresh tmp HOME so
// the sentinel (~/.engram/.onboarded) and DB are isolated from the developer's
// real setup. Each test creates its own HOME so there's no cross-test state
// leakage via the sentinel file.

import { describe, it, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ONBOARDING_TEXT } from "../../src/cli/onboarding-text";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");
const ONBOARDING_MD = resolve(import.meta.dir, "..", "..", "ONBOARDING.md");

function mkHome(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-onboarding-"));
  return d;
}

function touchSentinel(home: string): void {
  const dir = join(home, ".engram");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".onboarded"), JSON.stringify({ first_connected_at: 1700000000 }));
}

function runCli(home: string, args: string[]): { stdout: string; stderr: string; exitCode: number } {
  // Scoped env: fresh HOME + isolated DB path under that HOME so doctor's
  // openDb() doesn't touch the developer's real ~/.engram/engram.db.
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

describe("ONBOARDING.md ↔ ONBOARDING_TEXT in sync", () => {
  // The CLI ships ONBOARDING_TEXT as a TS string constant so it can be printed
  // without depending on the .md file at runtime. The repo-root .md is the
  // canonical source. They must stay byte-identical so the agent reading
  // either copy gets the same protocol.
  it("ONBOARDING.md body equals ONBOARDING_TEXT export", () => {
    const md = readFileSync(ONBOARDING_MD, "utf-8");
    expect(ONBOARDING_TEXT).toBe(md);
  });

  it("step 5 is 'Show off' with snapshot, step 6 is 'Start the daemon' with catchup", () => {
    // Codex finding: telling the agent to run `engram daemon` (a long-running
    // process) before `engram snapshot` makes onboarding hang forever — the
    // agent never reaches the snapshot step. Order must be snapshot, then
    // daemon-as-final-step.
    //
    // We anchor on the numbered step headers themselves so this test fails if
    // step 5 regresses to "Start the daemon" or step 6 reverts to a snapshot
    // earlier in the flow. The example block at the top of the doc keeps the
    // right words even when the steps are out of order, so we can't rely on
    // raw substring scans of the whole file.
    const md = readFileSync(ONBOARDING_MD, "utf-8");

    // Locate each numbered step header. The bold marker `**N. Title.**` is
    // the canonical structure used in "## The flow" — anchoring on this
    // means a swap of step 5 and 6 fails the test.
    const step5Idx = md.indexOf("**5. Show off.**");
    const step6Idx = md.indexOf("**6. Start the daemon (long-running).**");
    expect(step5Idx).toBeGreaterThan(0);
    expect(step6Idx).toBeGreaterThan(step5Idx);

    // Slice the body of step 5 (from its header to step 6) and step 6 (from
    // its header to step 7 or end).
    const step7Idx = md.indexOf("**7.", step6Idx);
    const step5Body = md.slice(step5Idx, step6Idx);
    const step6Body = md.slice(step6Idx, step7Idx > 0 ? step7Idx : md.length);

    // Step 5 must instruct snapshot. Step 5 must NOT instruct starting the
    // daemon (otherwise an agent reading 5 first launches a long-running
    // process and never reaches 6's snapshot prompt).
    expect(step5Body).toContain("engram snapshot");
    expect(step5Body).not.toMatch(/engram daemon --catchup/);

    // Step 6 must instruct daemon start with the catchup flag.
    expect(step6Body).toMatch(/engram daemon --catchup <N>/);
    // Sanity: step 6 doesn't tell the agent to first run snapshot here (that
    // belongs in step 5; duplicating it would invite the regression).
    expect(step6Body).not.toContain("engram snapshot");
  });

  it("daemon step warns the agent it's a long-running command", () => {
    const md = readFileSync(ONBOARDING_MD, "utf-8");
    // Some flavour of "this blocks / does not return / keep terminal open"
    // must be present, otherwise agents will treat daemon like a quick step
    // and never move on.
    expect(md.toLowerCase()).toMatch(
      /long-running|does not return|keep this terminal|stays running|separate (terminal|tab)/,
    );
  });
});

describe("bare engram — first-run onboarding", () => {
  it("sentinel absent → prints ONBOARDING.md content", () => {
    const home = mkHome();
    expect(existsSync(join(home, ".engram", ".onboarded"))).toBe(false);
    const { stdout, exitCode } = runCli(home, []);
    expect(exitCode).toBe(0);
    // Fresh-machine arm is unchanged by the agent-UX redesign; it still prints
    // ONBOARDING_TEXT pre-DB. The banner is the current onboarding doc heading
    // ("# engram — INSTALL & ONBOARDING GUIDE …") — the in-sync test above pins
    // ONBOARDING_TEXT to ONBOARDING.md byte-for-byte.
    expect(stdout).toContain("# engram — INSTALL & ONBOARDING GUIDE");
    // Must not fall through to the runtime skill text.
    expect(stdout).not.toContain("description: The user's personal memory system");
  });

  it("sentinel present (returning user) → renders today's tree, not SKILL/ONBOARDING", () => {
    // CONTRACT CHANGE (agent-UX redesign): bare `engram` for a returning user no
    // longer prints SKILL_TEXT — it renders today's date-coord tree at the
    // injection budget (with fallback-to-latest). On a fresh-but-onboarded HOME
    // with an empty DB, "today" has no data so the nearest-available fallback line
    // (or a not-yet-narrated tree) is shown — never the onboarding banner.
    const home = mkHome();
    touchSentinel(home);
    const { stdout, exitCode } = runCli(home, []);
    expect(exitCode).toBe(0);
    // It is the tree read surface (TEXT), not the onboarding doc and not the
    // SKILL frontmatter.
    expect(stdout).not.toContain("# engram ONBOARDING");
    expect(stdout).not.toContain("# engram — INSTALL & ONBOARDING GUIDE");
    expect(stdout).not.toMatch(/name:\s*engram/);
    // Empty DB → the tree read falls back to nearest-available / not-found tree
    // framing rather than the old skill dump.
    expect(stdout.toLowerCase()).toMatch(/nearest available|you are here|not found/);
  });

  it("--help → prints HELP_TEXT (not SKILL/ONBOARDING), exits 0", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["--help"]);
    expect(exitCode).toBe(0);
    // HELP_TEXT starts with the engram usage banner
    expect(stdout).toContain("engram — fractal memory");
    // Must contain command list entries from HELP_TEXT
    expect(stdout).toContain("engram doctor");
    expect(stdout).toContain("engram connect");
    // Must NOT show SKILL.md frontmatter
    expect(stdout).not.toContain("description: The user's personal memory system");
    // Must NOT show ONBOARDING banner
    expect(stdout).not.toContain("# engram ONBOARDING");
  });

  it("-h → same as --help, prints HELP_TEXT, exits 0", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["-h"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram — fractal memory");
    expect(stdout).not.toContain("description: The user's personal memory system");
  });
});

describe("engram doctor dispatch", () => {
  it("pretty: emits daemon + source list", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["doctor"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("daemon:");
    // One line per source. Expect at least the six known names.
    for (const name of ["claude", "codex", "openclaw", "git", "gmail", "calendar"]) {
      expect(stdout).toContain(name);
    }
  });

  it("--json: emits { ok, data } envelope with daemon + sources", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["doctor", "--json"]);
    expect(exitCode).toBe(0);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data).toBeDefined();
    expect(j.data.daemon).toBeDefined();
    expect(j.data.sources).toBeDefined();
    expect(j.data.sources.claude).toBeDefined();
    expect(j.data.sources.calendar).toBeDefined();
  });
});

describe("engram connect dispatch", () => {
  it("git --discover --json returns discovery payload", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["connect", "git", "--discover", "--json"]);
    // Exit 0 even when discovery yields zero roots — discovery isn't a failure.
    expect(exitCode).toBe(0);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(true);
    expect(j.data.source).toBe("git");
    // Discovery message is JSON-in-JSON (runConnect stuffs raw discovery into
    // `message`). Just confirm the shape is parseable.
    expect(typeof j.data.message).toBe("string");
  });

  it("unknown source → exit 2 with actionable UNKNOWN_SOURCE error", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["connect", "nope-not-a-source"]);
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe("UNKNOWN_SOURCE");
    expect(j.error.message).toContain("nope-not-a-source");
    // Actionable: lists known sources.
    expect(j.error.message).toContain("claude");
    expect(j.error.message).toContain("calendar");
  });

  it("missing source → exit 2 with MISSING_SOURCE error", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["connect"]);
    expect(exitCode).toBe(2);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe("MISSING_SOURCE");
  });
});

describe("engram init — CONFIG_EXISTS error message", () => {
  it("init when config exists → error message mentions engram doctor", () => {
    const home = mkHome();
    // Pre-create a config so CONFIG_EXISTS fires
    const engramDir = join(home, ".engram");
    mkdirSync(engramDir, { recursive: true });
    writeFileSync(join(engramDir, "config.json"), JSON.stringify({ model: "test" }));

    const { stdout, exitCode } = runCli(home, ["init"]);
    expect(exitCode).toBe(1);
    const j = JSON.parse(stdout.trim());
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe("CONFIG_EXISTS");
    expect(j.error.message).toContain("engram doctor");
    expect(j.error.message).toContain("--force");
  });
});

describe("engram auth calendar dispatch preserved", () => {
  // We can't drive interactive stdin in a spawned subprocess without a TTY,
  // but we can confirm the dispatch path resolves to the auth handler by
  // asking for help, which short-circuits before prompting.
  it("auth help → lists gmail usage, exits 0", () => {
    const home = mkHome();
    const { stdout, exitCode } = runCli(home, ["auth", "help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram auth gmail");
  });

  // Confirm auth calendar is a recognised subcommand — any unknown subcommand
  // hits the fallback which prints "unknown auth subcommand" to stderr.
  it("auth unknown-sub → stderr contains unknown-sub error, exit 2", () => {
    const home = mkHome();
    const { stderr, exitCode } = runCli(home, ["auth", "totally-not-real"]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("unknown auth subcommand");
  });
});
