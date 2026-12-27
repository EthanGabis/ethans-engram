// Claude Code connector.
//
// Flow:
//   1. detect → requires ~/.claude. If absent, fail actionable.
//   2. hook install:
//        - If sources.claude.path already configured → treat as previously
//          connected (config-state-as-sentinel). Idempotent success.
//        - Else if Claude plugin appears installed → no-op (plugin manages it).
//        - Else if --settings-fallback → runInstallHook settings-json merge.
//        - Else → requires_user_action: tell user to run /plugin install.
//   3. config write → sources.claude.path = ~/.claude/projects.
//   4. verify → spawn claude adapter; exit 0 = pass.
//
// Rollback cascade:
//   - Step 4 fail  → removeConfigKey(sources.claude.path) → uninstall hook if
//                    we installed via settings-fallback.
//   - Step 3 fail  → uninstall hook if we installed via settings-fallback.
//   - Steps 1/2 fail → nothing installed yet; no rollback needed.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { updateConfig, removeConfigKey } from "../../config";
import { nowSeconds } from "../../clock";
import { runInstallHook } from "../../cli/commands/install-hook";
import {
  type ConnectOpts,
  type ConnectResult,
  defaultVerifySpawn,
  verifyAdapter,
} from "../../cli/commands/connect/types";
import { detectClaude } from "./detect";

// ---------------------------------------------------------------------------
// Plugin detection — mirrors install-hook.ts:isEngramPluginInstalled. We don't
// import the internal helper; we inline the check so this connector is
// decoupled from install-hook's private API.
// ---------------------------------------------------------------------------

function isPluginInstalled(home: string): boolean {
  const jsonPath = join(home, ".claude", "plugins", "installed_plugins.json");
  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonPath, "utf-8"));
      if (findEngramEntry(parsed)) return true;
    } catch {
      // fall through
    }
  }
  const cacheDir = join(home, ".claude", "plugins", "cache");
  if (existsSync(cacheDir)) {
    try {
      for (const mkt of readdirSync(cacheDir)) {
        const mktDir = join(cacheDir, mkt);
        if (!isDir(mktDir)) continue;
        for (const plugin of readdirSync(mktDir)) {
          if (plugin !== "engram") continue;
          const pluginDir = join(mktDir, plugin);
          if (!isDir(pluginDir)) continue;
          const versions = readdirSync(pluginDir).filter((v) => isDir(join(pluginDir, v)));
          if (versions.length > 0) return true;
        }
      }
    } catch {
      // swallow
    }
  }
  return false;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function findEngramEntry(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  if (Array.isArray(parsed)) return parsed.some(findEngramEntry);
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.name === "string" && obj.name === "engram") return true;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k === "string" && /(^|[@/])engram($|[@/])/i.test(k)) return true;
    if (findEngramEntry(v)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, db, cfg, flags = {} } = opts;
  const actions: string[] = [];

  // Step 1 — detect
  const status = detectClaude(home, db, cfg);
  if (!status.installed) {
    return {
      ok: false,
      source: "claude",
      actions,
      message: "Claude Code not detected — install it from https://claude.com/claude-code first.",
      error: "no ~/.claude directory",
    };
  }
  actions.push("detected");

  // Step 2 — hook install
  let installedViaSettings = false;
  if (cfg.sources.claude?.connected === true) {
    // Idempotent: user has connected before.
    actions.push("hook: already connected (config present)");
  } else if (isPluginInstalled(home)) {
    actions.push("hook: plugin-managed");
  } else if (flags.settingsFallback) {
    const hookResult = await runInstallHook({ host: "claude-code", _homeOverride: home });
    if (!hookResult.ok) {
      return {
        ok: false,
        source: "claude",
        actions,
        message: hookResult.message,
        error: `settings.json merge failed: ${hookResult.message}`,
      };
    }
    installedViaSettings = true;
    actions.push(`installed hook: ${hookResult.mode}`);
  } else {
    return {
      ok: false,
      source: "claude",
      actions,
      message:
        "In Claude Code, run: /plugin marketplace add https://github.com/EthanGabis/ethans-engram.git, " +
        "then /plugin install engram@engram. Then re-run engram connect claude.",
      requires_user_action: true,
    };
  }

  // Step 3 — config write
  const configPath = join(home, ".claude", "projects");
  try {
    await updateConfig("sources.claude.path", configPath);
    actions.push("patched config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (installedViaSettings) {
      await runInstallHook({ host: "claude-code", uninstall: true, _homeOverride: home }).catch(() => {});
    }
    return {
      ok: false,
      source: "claude",
      actions,
      message: `config write failed: ${msg}`,
      error: msg,
    };
  }

  // Step 4 — verify
  const spawn = opts.spawn ?? defaultVerifySpawn();
  const now = nowSeconds();
  const verify = await verifyAdapter(spawn, "claude", now - 3600, now);
  if (!verify.ok) {
    await removeConfigKey("sources.claude.path").catch(() => {});
    if (installedViaSettings) {
      await runInstallHook({ host: "claude-code", uninstall: true, _homeOverride: home }).catch(() => {});
    }
    return {
      ok: false,
      source: "claude",
      actions,
      message: `adapter verify failed: ${verify.error}`,
      error: verify.error,
    };
  }
  actions.push("verified adapter");

  await updateConfig("sources.claude.connected", true);

  // No identity to seed: Claude Code gives no email or name.
  actions.push("identity: n/a (claude provides no email/name source)");

  return {
    ok: true,
    source: "claude",
    actions,
    message: `connected. sources.claude.path = ${configPath}`,
  };
}

// ---------------------------------------------------------------------------
// Disconnect — undo config + settings-fallback hook (if any). Plugin-managed
// hooks must be removed by the user via `/plugin uninstall engram@engram`.
// ---------------------------------------------------------------------------

export async function disconnect(opts: {
  home: string;
  db: import("bun:sqlite").Database;
  cfg: import("../../config").EngramConfig;
  flags?: Record<string, unknown>;
}): Promise<ConnectResult> {
  const { home } = opts;
  const actions: string[] = [];
  try {
    await removeConfigKey("sources.claude.path");
    actions.push("removed config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      source: "claude",
      actions,
      message: `config removal failed: ${msg}`,
      error: msg,
    };
  }
  await updateConfig("sources.claude.connected", false);
  const hookResult = await runInstallHook({ host: "claude-code", uninstall: true, _homeOverride: home });
  actions.push(`uninstalled hook: ${hookResult.mode}`);
  return {
    ok: true,
    source: "claude",
    actions,
    message: hookResult.message,
  };
}

