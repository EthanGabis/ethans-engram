// Gmail connector.
//
// Auth-gated source: creds live at ~/.engram/gmail.creds.json (or
// $ENGRAM_GMAIL_CREDS). Config is NOT patched — the daemon gates gmail
// ingestion on creds-file presence directly. If no creds exist we return an
// actionable error pointing at `engram auth gmail`.
//
// Flow:
//   1. detect → creds present?
//   2. hook install → N/A
//   3. config write → N/A (daemon reads creds file directly)
//   4. verify → spawn gmail adapter; exit 0 = pass.
//   5. identity seed → set cfg.user.primary.email from creds.user if unset.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { updateConfig, loadConfig, saveConfig } from "../../config";
import { nowSeconds } from "../../clock";
import {
  getUserIdentity,
  renderUserMarkdown,
  userMarkdownPath,
} from "../../identity";
import { writeNote } from "../../verbs/write-helpers";
import {
  type ConnectOpts,
  type ConnectResult,
  defaultVerifySpawn,
  verifyAdapter,
} from "../../cli/commands/connect/types";
import { detectGmail } from "./detect";

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, db, cfg } = opts;
  const actions: string[] = [];

  // Step 1 — detect (creds file is both "installed" and "auth" signal)
  const status = detectGmail(home, db, cfg);
  if (status.auth !== true) {
    return {
      ok: false,
      source: "gmail",
      actions,
      message: "no auth — run `engram auth gmail` first.",
      error: "missing gmail creds",
    };
  }
  actions.push("detected");

  // Steps 2–3 — N/A (no hook, no config patch)
  actions.push("hook: n/a");
  actions.push("config: n/a (daemon gates on creds file)");

  // Step 4 — verify
  const spawn = opts.spawn ?? defaultVerifySpawn();
  const now = nowSeconds();
  const verify = await verifyAdapter(spawn, "gmail", now - 3600, now);
  if (!verify.ok) {
    return {
      ok: false,
      source: "gmail",
      actions,
      message: `adapter verify failed: ${verify.error}`,
      error: verify.error,
    };
  }
  actions.push("verified adapter");

  actions.push(`engram scan gmail --days 14   # find likely-noise senders`);
  actions.push(`engram review-filters gmail   # uncheck what's real`);

  await updateConfig("sources.gmail.connected", true);

  // Phase 6: auto-seed user identity from gmail creds (best-effort)
  try {
    const credsPath = process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram", "gmail.creds.json");
    if (existsSync(credsPath)) {
      const creds = JSON.parse(readFileSync(credsPath, "utf-8")) as { user?: string };
      const sourceEmail = creds.user;
      if (sourceEmail) {
        const cfg = loadConfig();
        let cfgUpdated = false;

        if (!cfg.user?.primary?.email) {
          await updateConfig("user.primary.email", sourceEmail);
          cfgUpdated = true;
        }

        const finalPrimary = loadConfig().user?.primary?.email;
        if (finalPrimary && finalPrimary.toLowerCase() !== sourceEmail.toLowerCase()) {
          try {
            writeNote(opts.db, "onboarding:gmail", {
              type: "alias",
              text: `${sourceEmail} = ${finalPrimary}`,
              aliasMeta: {
                scope: "user",
                primary: finalPrimary,
                alias_kind: "email",
                alias_value: sourceEmail,
              },
            });
          } catch {
            // dedup or unknown refs — non-fatal
          }
        }

        const userMdPath = userMarkdownPath();
        const identity = getUserIdentity(opts.db);
        if (identity) {
          const auto = renderUserMarkdown(identity);
          let safeToWrite = !existsSync(userMdPath);
          if (!safeToWrite) {
            try {
              const existing = readFileSync(userMdPath, "utf-8");
              // Recognize all auto-rendered prefixes (current and legacy grandfathered).
              // "# Journal-keeper:" — current compact shape (post-voice-lock)
              // "# About the journal-keeper" — prior auto-rendered shape
              // "# You" — legacy shape from before third-person voice lock
              // Hand-rolled user.md files starting with anything else are preserved.
              const isAutoShape =
                existing.trimStart().startsWith("# About the journal-keeper") ||
                existing.trimStart().startsWith("# Journal-keeper:") ||
                existing.trimStart().startsWith("# You");
              safeToWrite = isAutoShape && existing.trim() !== auto.trim();
            } catch {
              safeToWrite = true;
            }
          }
          if (safeToWrite) {
            mkdirSync(dirname(userMdPath), { recursive: true });
            writeFileSync(userMdPath, auto, "utf-8");
          }
        }

        actions.push(cfgUpdated ? "identity: primary set" : "identity: alias note written");
      }
    }
  } catch (e) {
    actions.push(`identity seed skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  return {
    ok: true,
    source: "gmail",
    actions,
    message: "connected. gmail ingestion enabled (creds file present).",
  };
}

export async function disconnect(opts: {
  home: string;
  db: import("bun:sqlite").Database;
  cfg: import("../../config").EngramConfig;
  flags?: Record<string, unknown>;
}): Promise<ConnectResult> {
  void opts;
  const actions: string[] = [];
  await updateConfig("sources.gmail.connected", false);
  actions.push("flipped connected: false");
  return {
    ok: true,
    source: "gmail",
    actions,
    message: "disconnected (creds file preserved)",
  };
}
