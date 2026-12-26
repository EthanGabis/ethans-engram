// OpenClaw connector.
//
// Flow:
//   1. detect → ~/.openclaw dir AND `openclaw` binary on PATH.
//   2. hook install → runInstallHook({ host: "openclaw" }). Copies HOOK.md +
//      handler.js into ~/.openclaw/hooks/engram-snapshot/ and shells out
//      `openclaw hooks enable engram-snapshot`.
//   3. config write → sources.openclaw.path = ~/.openclaw/agents.
//   4. verify → spawn openclaw adapter; exit 0 = pass.
//
// Rollback cascade mirrors the standard order: step 4 fail undoes steps 3+2,
// step 3 fail undoes step 2.

import { join } from "node:path";

import { updateConfig, removeConfigKey } from "../../config";
import { nowSeconds } from "../../clock";
import { runInstallHook, type OpenclawShell } from "../../cli/commands/install-hook";
import {
  type ConnectOpts,
  type ConnectResult,
  defaultVerifySpawn,
  verifyAdapter,
} from "../../cli/commands/connect/types";
import { detectOpenclaw } from "./detect";

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, db, cfg, flags = {} } = opts;
  const actions: string[] = [];

  // Step 1 — detect
  const status = detectOpenclaw(home, db, cfg);
  if (!status.installed) {
    return {
      ok: false,
      source: "openclaw",
      actions,
      message:
        "OpenClaw not fully installed — need both ~/.openclaw directory AND " +
        "`openclaw` on PATH. Install OpenClaw first.",
      error: "openclaw prereq missing",
    };
  }
  actions.push("detected");

  // Step 2 — hook install
  const shell = flags._openclawShell as OpenclawShell | undefined;
  const pluginDir = flags._openclawPluginDir as string | undefined;
  const hookResult = await runInstallHook({
    host: "openclaw",
    _homeOverride: home,
    _openclawShell: shell,
    _openclawPluginDir: pluginDir,
  });
  if (!hookResult.ok) {
    return {
      ok: false,
      source: "openclaw",
      actions,
      message: hookResult.message,
      error: `openclaw hook install failed: ${hookResult.message}`,
    };
  }
  actions.push(`installed hook: ${hookResult.mode}`);

  // Step 3 — config write
  const path = join(home, ".openclaw", "agents");
  try {
    await updateConfig("sources.openclaw.path", path);
    actions.push("patched config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await runInstallHook({
      host: "openclaw",
      uninstall: true,
      _homeOverride: home,
      _openclawShell: shell,
      _openclawPluginDir: pluginDir,
    }).catch(() => {});
    return {
      ok: false,
      source: "openclaw",
      actions,
      message: `config write failed: ${msg}`,
      error: msg,
    };
  }

  // Step 4 — verify
  const spawn = opts.spawn ?? defaultVerifySpawn();
  const verify = await verifyAdapter(spawn, "openclaw", 0, nowSeconds());
  if (!verify.ok) {
    await removeConfigKey("sources.openclaw.path").catch(() => {});
    await runInstallHook({
      host: "openclaw",
      uninstall: true,
      _homeOverride: home,
      _openclawShell: shell,
      _openclawPluginDir: pluginDir,
    }).catch(() => {});
    return {
      ok: false,
      source: "openclaw",
      actions,
      message: `adapter verify failed: ${verify.error}`,
      error: verify.error,
    };
  }
  actions.push("verified adapter");

  await updateConfig("sources.openclaw.connected", true);
  actions.push("identity: n/a (openclaw has no email source)");

  return {
    ok: true,
    source: "openclaw",
    actions,
    message: `connected. sources.openclaw.path = ${path}`,
  };
}

export async function disconnect(opts: {
  home: string;
  db: import("bun:sqlite").Database;
  cfg: import("../../config").EngramConfig;
  flags?: Record<string, unknown>;
}): Promise<ConnectResult> {
  const { home, flags = {} } = opts;
  const actions: string[] = [];
  try {
    await removeConfigKey("sources.openclaw.path");
    actions.push("removed config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      source: "openclaw",
      actions,
      message: `config removal failed: ${msg}`,
      error: msg,
    };
  }
  await updateConfig("sources.openclaw.connected", false);
  const hookResult = await runInstallHook({
    host: "openclaw",
    uninstall: true,
    _homeOverride: home,
    _openclawShell: flags._openclawShell as OpenclawShell | undefined,
    _openclawPluginDir: flags._openclawPluginDir as string | undefined,
  });
  actions.push(`uninstalled hook: ${hookResult.mode}`);
  return {
    ok: true,
    source: "openclaw",
    actions,
    message: hookResult.message,
  };
}

