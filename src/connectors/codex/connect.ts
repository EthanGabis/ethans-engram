// Codex connector. Mirrors claude/connect.ts, with two differences:
//   (a) Codex has no `installed_plugins.json` signal. Dir existence is the
//       only install signal; config state becomes the "previously connected"
//       sentinel.
//   (b) Codex has no adapter: its events are not imported. The plugin only gives Codex access to
//       the memory, so there is nothing to verify after the config is written.

import { updateConfig, removeConfigKey } from "../../config";
import { runInstallHook } from "../../cli/commands/install-hook";
import type {
  ConnectOpts,
  ConnectResult,
  DisconnectOpts,
} from "../../cli/commands/connect/types";
import { detectCodex } from "./detect";

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, db, cfg, flags = {} } = opts;
  const actions: string[] = [];

  // Step 1 — detect
  const status = detectCodex(home, db, cfg);
  if (!status.installed) {
    return {
      ok: false,
      source: "codex",
      actions,
      message: "Codex not detected — install Codex first (~/.codex directory missing).",
      error: "no ~/.codex directory",
    };
  }
  actions.push("detected");

  // Step 2 — hook install
  //
  // Codex has no programmatic plugin-installed signal. Treat the connected
  // flag as "user has connected before" (same as claude's fallback path).
  let installedViaSettings = false;
  if (cfg.sources.codex?.connected === true) {
    actions.push("hook: already connected (config present)");
  } else if (flags.settingsFallback) {
    const hookResult = await runInstallHook({ host: "codex", _homeOverride: home });
    if (!hookResult.ok) {
      return {
        ok: false,
        source: "codex",
        actions,
        message: hookResult.message,
        error: `codex hook install failed: ${hookResult.message}`,
      };
    }
    installedViaSettings = true;
    actions.push(`installed hook: ${hookResult.mode}`);
  } else {
    return {
      ok: false,
      source: "codex",
      actions,
      message:
        "In Codex, run: /plugin marketplace add https://github.com/EthanGabis/ethans-engram.git, " +
        "then /plugin install engram@engram. Then re-run engram connect codex.",
      requires_user_action: true,
    };
  }

  // Step 3 — config write
  const path = `${home}/.codex`;
  try {
    await updateConfig("sources.codex.path", path);
    actions.push("patched config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (installedViaSettings) {
      await runInstallHook({ host: "codex", uninstall: true, _homeOverride: home }).catch(() => {});
    }
    return {
      ok: false,
      source: "codex",
      actions,
      message: `config write failed: ${msg}`,
      error: msg,
    };
  }

  // Step 4 — no verify, because there is no adapter
  actions.push("verified: plugin-only (no adapter yet)");

  await updateConfig("sources.codex.connected", true);

  // No identity to seed: Codex gives no email or name.
  actions.push("identity: n/a (codex provides no email/name source)");

  return {
    ok: true,
    source: "codex",
    actions,
    message: "connected (ingestion pending codex adapter)",
  };
}

export async function disconnect(opts: DisconnectOpts): Promise<ConnectResult> {
  const { home } = opts;
  const actions: string[] = [];
  try {
    await removeConfigKey("sources.codex.path");
    actions.push("removed config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      source: "codex",
      actions,
      message: `config removal failed: ${msg}`,
      error: msg,
    };
  }
  await updateConfig("sources.codex.connected", false);
  const hookResult = await runInstallHook({ host: "codex", uninstall: true, _homeOverride: home });
  actions.push(`uninstalled hook: ${hookResult.mode}`);
  return {
    ok: true,
    source: "codex",
    actions,
    message: hookResult.message,
  };
}
