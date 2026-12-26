// Calendar connect/disconnect handlers.
//
// Auth-gated: creds at ~/.engram/calendar.creds.json (or
// $ENGRAM_CALENDAR_CREDS). Config is not patched (other than the
// sources.calendar.connected flag). If no creds present we direct the user
// to `engram auth calendar`.
//
// Moved from src/cli/commands/connect/calendar.ts as part of the
// connector-colocation refactor (Phase 1.6). The colocated Connector
// (`./index.ts`) wires these alongside detect/render/normalize/auth.

import { updateConfig } from "../../config";
import { nowSeconds } from "../../clock";
import {
  type ConnectOpts,
  type ConnectResult,
  type DisconnectOpts,
  defaultVerifySpawn,
  verifyAdapter,
} from "../../cli/commands/connect/types";
import { detectCalendar } from "./detect";

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, db, cfg } = opts;
  const actions: string[] = [];

  const status = detectCalendar(home, db, cfg);
  if (status.auth !== true) {
    return {
      ok: false,
      source: "calendar",
      actions,
      message: "no auth — run `engram auth calendar` first.",
      error: "missing calendar creds",
    };
  }
  actions.push("detected");
  actions.push("hook: n/a");
  actions.push("config: n/a (daemon gates on creds file)");

  const spawn = opts.spawn ?? defaultVerifySpawn();
  const now = nowSeconds();
  const verify = await verifyAdapter(spawn, "calendar", now - 3600, now);
  if (!verify.ok) {
    return {
      ok: false,
      source: "calendar",
      actions,
      message: `adapter verify failed: ${verify.error}`,
      error: verify.error,
    };
  }
  actions.push("verified adapter");

  await updateConfig("sources.calendar.connected", true);
  actions.push("identity: n/a (calendar has no email source)");

  return {
    ok: true,
    source: "calendar",
    actions,
    message: "connected. calendar ingestion enabled (creds file present).",
  };
}

export async function disconnect(opts: DisconnectOpts): Promise<ConnectResult> {
  void opts;
  const actions: string[] = [];
  await updateConfig("sources.calendar.connected", false);
  actions.push("flipped connected: false");
  return {
    ok: true,
    source: "calendar",
    actions,
    message: "disconnected (creds file preserved)",
  };
}
