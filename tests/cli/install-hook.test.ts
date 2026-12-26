// Unit tests for runInstallHook.
//
// All tests use _homeOverride pointing at a fresh tmp dir, so NOTHING
// touches the real ~/.claude / ~/.engram. Each test builds its own scenario
// (Claude Code with/without plugin, Codex, Cursor, unknown) and asserts the
// returned result + the actual filesystem state.

import { describe, it, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInstallHook } from "../../src/cli/commands/install-hook";

const scratchDirs: string[] = [];

function makeHome(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-install-hook-test-"));
  scratchDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
});

function settingsPath(home: string): string {
  return join(home, ".claude", "settings.json");
}
function agentsMdPath(home: string): string {
  return join(home, ".engram", "AGENTS.md");
}

describe("install-hook — fresh Claude Code (no settings.json)", () => {
  it("creates settings.json with SessionStart + PreCompact entries", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("claude-code");
    expect(res.mode).toBe("settings-json");
    expect(existsSync(settingsPath(home))).toBe(true);

    const settings = JSON.parse(readFileSync(settingsPath(home), "utf-8"));
    expect(settings.hooks).toBeDefined();
    expect(Array.isArray(settings.hooks.SessionStart)).toBe(true);
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].matcher).toBe("startup|clear|compact");
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
      "engram snapshot --hook-json --max-tokens 8000",
    );
    expect(settings.hooks.SessionStart[0].hooks[0].timeout).toBe(5);

    expect(Array.isArray(settings.hooks.PreCompact)).toBe(true);
    expect(settings.hooks.PreCompact).toHaveLength(1);
    // PreCompact entry has NO matcher
    expect(settings.hooks.PreCompact[0].matcher).toBeUndefined();
    expect(settings.hooks.PreCompact[0].hooks[0].command).toBe(
      "engram snapshot --hook-json --max-tokens 8000",
    );

    // AGENTS.md always written
    expect(existsSync(agentsMdPath(home))).toBe(true);
    expect(res.changed).toContain(settingsPath(home));
    expect(res.changed).toContain(agentsMdPath(home));
  });
});

describe("install-hook — preserves existing unrelated hooks", () => {
  it("merges without clobbering pre-existing hook entries", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    const preExisting = {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo hi", timeout: 2 }] },
        ],
        SessionStart: [
          {
            matcher: "startup",
            hooks: [{ type: "command", command: "some-other-tool", timeout: 3 }],
          },
        ],
      },
    };
    writeFileSync(settingsPath(home), JSON.stringify(preExisting, null, 2));

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("settings-json");

    const settings = JSON.parse(readFileSync(settingsPath(home), "utf-8"));
    // Unrelated hook preserved
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("echo hi");
    // Existing SessionStart entry preserved, engram entry appended
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe("some-other-tool");
    expect(settings.hooks.SessionStart[1].hooks[0].command).toContain("engram snapshot");
    // PreCompact added
    expect(settings.hooks.PreCompact).toHaveLength(1);
  });
});

describe("install-hook — idempotent on re-run", () => {
  it("second run leaves settings.json unchanged and says already installed", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));

    await runInstallHook({ _homeOverride: home });
    const firstBytes = readFileSync(settingsPath(home), "utf-8");

    const res2 = await runInstallHook({ _homeOverride: home });
    const secondBytes = readFileSync(settingsPath(home), "utf-8");

    expect(res2.ok).toBe(true);
    expect(res2.mode).toBe("settings-json");
    expect(res2.message.toLowerCase()).toContain("already");
    expect(secondBytes).toBe(firstBytes);
    // settings.json should NOT appear in changed[] the second time — nothing mutated.
    expect(res2.changed).not.toContain(settingsPath(home));
  });
});

describe("install-hook — plugin installed via installed_plugins.json", () => {
  it("returns mode=plugin without touching settings.json", async () => {
    const home = makeHome();
    const pluginsDir = join(home, ".claude", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({ plugins: [{ name: "engram", version: "0.1.0" }] }, null, 2),
    );

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("claude-code");
    expect(res.mode).toBe("plugin");
    expect(existsSync(settingsPath(home))).toBe(false);
    expect(res.changed).toHaveLength(0);
  });
});

describe("install-hook — plugin detected via cache glob", () => {
  it("returns mode=plugin when cache has engram/<version>/", async () => {
    const home = makeHome();
    const versionDir = join(
      home, ".claude", "plugins", "cache", "engram-marketplace", "engram", "0.1.0",
    );
    mkdirSync(versionDir, { recursive: true });

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("plugin");
    expect(existsSync(settingsPath(home))).toBe(false);
  });
});

describe("install-hook — uninstall removes only engram hooks", () => {
  it("install then uninstall leaves unrelated hooks intact", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    writeFileSync(settingsPath(home), JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo hi", timeout: 2 }] },
        ],
      },
    }));

    await runInstallHook({ _homeOverride: home });
    const res = await runInstallHook({ _homeOverride: home, uninstall: true });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("uninstalled");

    const settings = JSON.parse(readFileSync(settingsPath(home), "utf-8"));
    // Unrelated hook preserved
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("echo hi");
    // engram keys gone
    expect(settings.hooks.SessionStart).toBeUndefined();
    expect(settings.hooks.PreCompact).toBeUndefined();
  });
});

describe("install-hook — uninstall with only engram hooks drops hooks key", () => {
  it("removes the 'hooks' key entirely when nothing else remains", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));

    await runInstallHook({ _homeOverride: home });
    const res = await runInstallHook({ _homeOverride: home, uninstall: true });

    expect(res.ok).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath(home), "utf-8"));
    expect(settings.hooks).toBeUndefined();
  });
});

describe("install-hook — dry run plans without writing", () => {
  it("does not create settings.json and lists intended changes", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));

    const res = await runInstallHook({ _homeOverride: home, dryRun: true });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("settings-json");
    expect(existsSync(settingsPath(home))).toBe(false);
    expect(existsSync(agentsMdPath(home))).toBe(false);
    expect(res.changed).toContain(settingsPath(home));
    expect(res.changed).toContain(agentsMdPath(home));
    expect(res.message.toLowerCase()).toContain("would install");
  });
});

describe("install-hook — Codex host detected", () => {
  it("mode=instructions-only, writes AGENTS.md, no settings.json", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".codex"));

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("codex");
    expect(res.mode).toBe("instructions-only");
    expect(existsSync(settingsPath(home))).toBe(false);
    expect(existsSync(agentsMdPath(home))).toBe(true);
    expect(res.changed).toContain(agentsMdPath(home));
    const body = readFileSync(agentsMdPath(home), "utf-8");
    expect(body).toContain("engram snapshot");
  });
});

describe("install-hook — Cursor host detected", () => {
  it("mode=instructions-only, message mentions cursor", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".cursor"));

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("cursor");
    expect(res.mode).toBe("instructions-only");
    expect(res.message.toLowerCase()).toContain("cursor");
  });
});

describe("install-hook — unknown host", () => {
  it("mode=instructions-only with generic contract", async () => {
    const home = makeHome();
    // Bare tmpHome — no .claude/.codex/.cursor

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("unknown");
    expect(res.mode).toBe("instructions-only");
    expect(existsSync(agentsMdPath(home))).toBe(true);
    expect(res.message).toContain("engram snapshot");
  });
});

describe("install-hook — atomic write cleans up .tmp on success", () => {
  it("no .tmp file remains next to settings.json after a normal install", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));

    await runInstallHook({ _homeOverride: home });

    const claudeFiles = readdirSync(join(home, ".claude"));
    expect(claudeFiles).toContain("settings.json");
    expect(claudeFiles).not.toContain("settings.json.tmp");
  });
});

describe("install-hook — forced host overrides auto-detect", () => {
  it("honours flags.host even when the real dir matches something else", async () => {
    const home = makeHome();
    // Real dir is .claude, but caller forces codex.
    mkdirSync(join(home, ".claude"));

    const res = await runInstallHook({ _homeOverride: home, host: "codex" });

    expect(res.host).toBe("codex");
    expect(res.mode).toBe("instructions-only");
    // And settings.json should NOT have been touched.
    expect(existsSync(settingsPath(home))).toBe(false);
  });
});

describe("install-hook — uninstall when plugin-managed", () => {
  it("prints /plugin uninstall guidance, leaves settings.json alone", async () => {
    const home = makeHome();
    const pluginsDir = join(home, ".claude", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({ plugins: [{ name: "engram" }] }),
    );
    // Also write a settings.json that shouldn't be touched.
    writeFileSync(settingsPath(home), JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "x", timeout: 1 }] }] },
    }));
    const before = readFileSync(settingsPath(home), "utf-8");

    const res = await runInstallHook({ _homeOverride: home, uninstall: true });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("plugin");
    expect(res.message).toContain("/plugin uninstall");
    expect(readFileSync(settingsPath(home), "utf-8")).toBe(before);
  });
});

describe("install-hook — corrupt settings.json returns structured error", () => {
  it("install on corrupt settings.json does not throw; message names file + parse error", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    writeFileSync(settingsPath(home), "{not valid json");

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(false);
    expect(res.host).toBe("claude-code");
    expect(res.mode).toBe("settings-json");
    expect(res.changed).toHaveLength(0);
    expect(res.message).toContain(settingsPath(home));
    expect(res.message.toLowerCase()).toContain("not valid json");
    // settings.json must be left alone — we don't overwrite a file we couldn't parse.
    expect(readFileSync(settingsPath(home), "utf-8")).toBe("{not valid json");
    // AGENTS.md must NOT have been written — failure path is side-effect-free.
    expect(existsSync(agentsMdPath(home))).toBe(false);
  });

  it("uninstall on corrupt settings.json also returns structured error", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    writeFileSync(settingsPath(home), "{not valid json");

    const res = await runInstallHook({ _homeOverride: home, uninstall: true });

    expect(res.ok).toBe(false);
    expect(res.mode).toBe("uninstalled");
    expect(res.changed).toHaveLength(0);
    expect(res.message.toLowerCase()).toContain("not valid json");
  });
});

describe("install-hook — real Claude Code installed_plugins.json shape", () => {
  it("detects plugin via real shape { version, plugins: { \"engram@engram\": [...] } }", async () => {
    const home = makeHome();
    const pluginsDir = join(home, ".claude", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "engram@engram": [{ version: "0.1.0", enabled: true }],
          "some-other@marketplace": [{ version: "1.0.0", enabled: true }],
        },
      }),
    );

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("plugin");
    expect(res.changed).toEqual([]);
  });

  it("does not false-positive on engram-like plugin names", async () => {
    const home = makeHome();
    const pluginsDir = join(home, ".claude", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "engrammarket@marketplace": [{ version: "1.0.0" }],
          "engramless@marketplace": [{ version: "1.0.0" }],
        },
      }),
    );

    const res = await runInstallHook({ _homeOverride: home });

    expect(res.mode).toBe("settings-json");
  });
});

describe("install-hook — uninstall when nothing is installed", () => {
  it("returns cleanly with mode=uninstalled and no changes", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".claude"));
    // no settings.json at all

    const res = await runInstallHook({ _homeOverride: home, uninstall: true });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("uninstalled");
    expect(res.changed).toHaveLength(0);
  });
});
