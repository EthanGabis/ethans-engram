// Tests for the openclaw branch of runInstallHook.
//
// Uses the public `_openclawShell` + `_openclawPluginDir` injection seams
// on InstallHookFlags — no `mock.module("node:child_process")` needed. That
// keeps us immune to the bun-test cross-file mock leakage issue while still
// covering: fresh install, idempotency, missing binary, shell-out failure,
// uninstall, uninstall when binary is gone, host detection, and auto-detect.

import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runInstallHook,
  type OpenclawShell,
} from "../../src/cli/commands/install-hook";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const scratchDirs: string[] = [];

function makeHome(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-openclaw-test-"));
  scratchDirs.push(d);
  return d;
}

/** Build a fake plugin source dir with HOOK.md + handler.js, so tests don't
 *  depend on the real repo-root `plugins/openclaw/` layout surviving. */
function makePluginSource(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-openclaw-src-"));
  scratchDirs.push(d);
  writeFileSync(join(d, "HOOK.md"), "# test hook\n");
  writeFileSync(join(d, "handler.js"), "// test handler\nexport default () => {};\n");
  return d;
}

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
});

function hookDir(home: string): string {
  return join(home, ".openclaw", "hooks", "engram-snapshot");
}

type Call = { fn: "which" | "enable" | "disable"; arg: string };

interface FakeShellOptions {
  whichOk?: boolean;
  enableOk?: boolean;
  enableErr?: { stdout?: string; stderr?: string; code?: number };
  disableOk?: boolean;
  disableErr?: { stdout?: string; stderr?: string; code?: number };
}

function fakeShell(opts: FakeShellOptions = {}): { shell: OpenclawShell; calls: Call[] } {
  const calls: Call[] = [];
  const shell: OpenclawShell = {
    async which(bin) {
      calls.push({ fn: "which", arg: bin });
      return opts.whichOk ?? true;
    },
    async enable(hookName) {
      calls.push({ fn: "enable", arg: hookName });
      if (opts.enableOk === false || opts.enableErr) {
        const err = Object.assign(new Error("openclaw enable failed"), opts.enableErr ?? {});
        throw err;
      }
      return { stdout: "ok\n", stderr: "" };
    },
    async disable(hookName) {
      calls.push({ fn: "disable", arg: hookName });
      if (opts.disableOk === false || opts.disableErr) {
        const err = Object.assign(new Error("openclaw disable failed"), opts.disableErr ?? {});
        throw err;
      }
      return { stdout: "ok\n", stderr: "" };
    },
  };
  return { shell, calls };
}

// ---------------------------------------------------------------------------
// 1. Fresh install — copies both files + shells out to `openclaw hooks enable`
// ---------------------------------------------------------------------------

describe("install-hook openclaw — fresh install", () => {
  it("creates ~/.openclaw/hooks/engram-snapshot/ with HOOK.md and handler.js", async () => {
    const home = makeHome();
    const src = makePluginSource();
    const { shell, calls } = fakeShell();

    const res = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("openclaw");
    expect(res.mode).toBe("openclaw-dir");

    expect(existsSync(join(hookDir(home), "HOOK.md"))).toBe(true);
    expect(existsSync(join(hookDir(home), "handler.js"))).toBe(true);
    // Verify content came from our fake source dir (not the real plugins/ dir).
    expect(readFileSync(join(hookDir(home), "HOOK.md"), "utf-8")).toBe("# test hook\n");

    // which → enable, in that order
    expect(calls.map((c) => c.fn)).toEqual(["which", "enable"]);
    expect(calls[1]!.arg).toBe("engram-snapshot");

    // Reminder about gateway restart must be in the message.
    expect(res.message.toLowerCase()).toContain("restart");
    // And the path we wrote to.
    expect(res.message).toContain(hookDir(home));
  });
});

// ---------------------------------------------------------------------------
// 2. Idempotent — running install twice overwrites cleanly
// ---------------------------------------------------------------------------

describe("install-hook openclaw — idempotent", () => {
  it("second install produces same files + same shell-out flow", async () => {
    const home = makeHome();
    const src = makePluginSource();
    const { shell, calls } = fakeShell();

    await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });
    const firstHook = readFileSync(join(hookDir(home), "HOOK.md"), "utf-8");

    const res2 = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });
    const secondHook = readFileSync(join(hookDir(home), "HOOK.md"), "utf-8");

    expect(res2.ok).toBe(true);
    expect(res2.mode).toBe("openclaw-dir");
    // File content is stable (copy overwrites).
    expect(secondHook).toBe(firstHook);
    // Each invocation did which+enable — no double-register side effects, shell-out is
    // the thing that de-duplicates on the openclaw side.
    expect(calls.filter((c) => c.fn === "enable")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Missing openclaw binary — clean actionable error, no files written
// ---------------------------------------------------------------------------

describe("install-hook openclaw — missing binary", () => {
  it("returns ok=false with a clear message and writes nothing", async () => {
    const home = makeHome();
    const src = makePluginSource();
    const { shell, calls } = fakeShell({ whichOk: false });

    const res = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.ok).toBe(false);
    expect(res.host).toBe("openclaw");
    expect(res.message.toLowerCase()).toContain("openclaw");
    expect(res.message.toLowerCase()).toContain("not on path");
    expect(res.changed).toHaveLength(0);
    // No files on disk
    expect(existsSync(hookDir(home))).toBe(false);
    // Enable was never attempted
    expect(calls.some((c) => c.fn === "enable")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. `openclaw hooks enable` fails — leaves files, reports both streams
// ---------------------------------------------------------------------------

describe("install-hook openclaw — enable shell-out failure", () => {
  it("leaves files on disk and emits error with combined stdout+stderr", async () => {
    const home = makeHome();
    const src = makePluginSource();
    const { shell } = fakeShell({
      enableErr: { stdout: "partial out\n", stderr: "boom stderr\n", code: 1 },
    });

    const res = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.ok).toBe(false);
    expect(res.host).toBe("openclaw");
    expect(res.message).toContain("partial out");
    expect(res.message).toContain("boom stderr");
    // Files were written before the enable attempt — they remain for retry.
    expect(existsSync(join(hookDir(home), "HOOK.md"))).toBe(true);
    expect(existsSync(join(hookDir(home), "handler.js"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Uninstall — clean removal after successful disable
// ---------------------------------------------------------------------------

describe("install-hook openclaw — uninstall", () => {
  it("removes hook dir and calls `openclaw hooks disable`", async () => {
    const home = makeHome();
    const src = makePluginSource();
    const { shell, calls } = fakeShell();

    // Install first so we have something to uninstall.
    await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      _openclawShell: shell,
      _openclawPluginDir: src,
    });
    expect(existsSync(hookDir(home))).toBe(true);

    const res = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      uninstall: true,
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("uninstalled");
    expect(existsSync(hookDir(home))).toBe(false);
    expect(calls.filter((c) => c.fn === "disable")).toHaveLength(1);
    expect(res.changed).toContain(hookDir(home));
  });
});

// ---------------------------------------------------------------------------
// 6. Uninstall when openclaw binary is gone — still removes dir
// ---------------------------------------------------------------------------

describe("install-hook openclaw — uninstall tolerant of missing binary", () => {
  it("best-effort: continues and removes dir even when shell disable fails", async () => {
    const home = makeHome();
    mkdirSync(hookDir(home), { recursive: true });
    writeFileSync(join(hookDir(home), "HOOK.md"), "stale\n");

    // Every shell call throws.
    const shell: OpenclawShell = {
      async which() { throw new Error("ENOENT"); },
      async enable() { throw new Error("ENOENT"); },
      async disable() { throw new Error("ENOENT"); },
    };

    const res = await runInstallHook({
      _homeOverride: home,
      host: "openclaw",
      uninstall: true,
      _openclawShell: shell,
    });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("uninstalled");
    expect(existsSync(hookDir(home))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. Host detection — `.openclaw/` dir resolves to "openclaw" (absent Claude Code)
// ---------------------------------------------------------------------------

describe("install-hook openclaw — host detection", () => {
  it("detects openclaw when ~/.openclaw/ exists and ~/.claude/ does not", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".openclaw"));
    const src = makePluginSource();
    const { shell } = fakeShell();

    const res = await runInstallHook({
      _homeOverride: home,
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.host).toBe("openclaw");
    expect(res.mode).toBe("openclaw-dir");
  });

  it("claude-code takes precedence when both ~/.claude and ~/.openclaw exist", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".openclaw"));
    const src = makePluginSource();
    const { shell } = fakeShell();

    const res = await runInstallHook({
      _homeOverride: home,
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.host).toBe("claude-code");
    // And no openclaw files should have been written.
    expect(existsSync(hookDir(home))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 8. Auto-detect via bare `install-hook` (no --host) — picks openclaw when detected
// ---------------------------------------------------------------------------

describe("install-hook openclaw — auto-detect dispatch", () => {
  it("bare runInstallHook picks openclaw branch when only .openclaw/ is present", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".openclaw"));
    const src = makePluginSource();
    const { shell, calls } = fakeShell();

    const res = await runInstallHook({
      _homeOverride: home,
      _openclawShell: shell,
      _openclawPluginDir: src,
    });

    expect(res.host).toBe("openclaw");
    expect(res.mode).toBe("openclaw-dir");
    // Sanity: actual files written, not instructions-only
    const files = readdirSync(hookDir(home));
    expect(files.sort()).toEqual(["HOOK.md", "handler.js"]);
    // And shell-out happened
    expect(calls.map((c) => c.fn)).toEqual(["which", "enable"]);
  });
});
