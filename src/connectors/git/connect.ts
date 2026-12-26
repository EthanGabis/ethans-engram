// Git connector.
//
// Three modes keyed off `flags`:
//   --discover         Run discoverGitRoots(home). Print results. NO config write.
//   --roots=a,b,c      Validate + write sources.git.roots. Run verify.
//   (neither)          Print help + exit 0.
//
// Verify for git uses since_ts=0 (we want the full catchup range) — matches
// the openclaw case. The daemon's live-mode adapter run uses per-source
// watermarks; verify doesn't need to advance them.

import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { updateConfig, removeConfigKey, loadConfig } from "../../config";
import { getUserIdentity, renderUserMarkdown, userMarkdownPath } from "../../identity";
import { writeNote } from "../../verbs/write-helpers";
import { nowSeconds } from "../../clock";
import {
  type ConnectOpts,
  type ConnectResult,
  defaultVerifySpawn,
  verifyAdapter,
} from "../../cli/commands/connect/types";
import { detectGit } from "./detect";
import { discoverGitRoots } from "./discovery";

const HELP_TEXT = `engram connect git

  --discover         Scan home dir for likely git-root folders. Prints JSON
                     (when piped) or a pretty list (TTY). Does not change config.
  --roots=a,b,c      Set sources.git.roots to the given comma-separated paths,
                     validate each, then verify the adapter.

Example:
  engram connect git --discover
  engram connect git --roots=~/Desktop/Projects,~/code`;

interface GitDiscoveryJson {
  discovery: Array<{ root: string; count: number; repos: string[] }>;
}

export async function connect(opts: ConnectOpts): Promise<ConnectResult> {
  const { home, flags = {} } = opts;
  const actions: string[] = [];

  // --discover — read-only; no config write, no verify.
  if (flags.discover) {
    const discovery = discoverGitRoots(home);
    const payload: GitDiscoveryJson = {
      discovery: discovery.map((d) => ({ root: d.root, count: d.count, repos: d.repos })),
    };
    actions.push("discovered git roots");
    return {
      ok: true,
      source: "git",
      actions,
      message: JSON.stringify(payload, null, 2),
    };
  }

  // --roots=a,b,c — parse + validate + config + verify.
  if (typeof flags.roots === "string" && flags.roots.trim()) {
    const rawRoots = (flags.roots as string).split(",").map((s) => s.trim()).filter(Boolean);
    const invalid: string[] = [];
    const valid: string[] = [];
    for (const root of rawRoots) {
      if (!existsSync(root)) {
        invalid.push(root);
        continue;
      }
      try {
        if (!statSync(root).isDirectory()) {
          invalid.push(root);
          continue;
        }
      } catch {
        invalid.push(root);
        continue;
      }
      valid.push(root);
    }

    if (invalid.length > 0) {
      return {
        ok: false,
        source: "git",
        actions,
        message: `invalid roots (must be existing directories): ${invalid.join(", ")}`,
        error: "bad roots",
      };
    }
    if (valid.length === 0) {
      return {
        ok: false,
        source: "git",
        actions,
        message: "no valid roots provided",
        error: "empty roots",
      };
    }
    actions.push("detected");

    // Hook install — N/A for git
    actions.push("hook: n/a");

    // Config write
    try {
      await updateConfig("sources.git.roots", valid);
      actions.push("patched config");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        source: "git",
        actions,
        message: `config write failed: ${msg}`,
        error: msg,
      };
    }

    // Verify
    const spawn = opts.spawn ?? defaultVerifySpawn();
    const verify = await verifyAdapter(spawn, "git", 0, nowSeconds());
    if (!verify.ok) {
      await removeConfigKey("sources.git.roots").catch(() => {});
      return {
        ok: false,
        source: "git",
        actions,
        message: `adapter verify failed: ${verify.error}`,
        error: verify.error,
      };
    }
    actions.push("verified adapter");

    await updateConfig("sources.git.connected", true);

    // Identity seeding: walk configured roots for git repos, collect user.email/name.
    try {
      const cfgForId = loadConfig();
      const roots: string[] = (cfgForId.sources.git?.roots ?? []) as string[];
      const seen = new Set<string>();
      const collected: { email: string; name?: string }[] = [];

      // Find git repos under a root directory (depth ≤ 3, mirrors git-discovery.ts).
      function findRepos(dir: string, depth: number): string[] {
        if (depth < 0) return [];
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
        const repos: string[] = [];
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          if (e.name === ".git") { repos.push(dir); return repos; }
          if (e.name.startsWith(".") || e.name === "node_modules") continue;
          repos.push(...findRepos(join(dir, e.name), depth - 1));
        }
        return repos;
      }

      async function collectFromRepo(repoPath: string): Promise<void> {
        const emailResult = await Bun.$`git -C ${repoPath} config --get user.email`.nothrow().quiet();
        const email = emailResult.exitCode === 0 ? emailResult.stdout.toString().trim() : "";
        const nameResult = await Bun.$`git -C ${repoPath} config --get user.name`.nothrow().quiet();
        const name = nameResult.exitCode === 0 ? nameResult.stdout.toString().trim() : "";
        if (email && !seen.has(email.toLowerCase())) {
          seen.add(email.toLowerCase());
          collected.push({ email, name: name || undefined });
        }
      }

      for (const root of roots) {
        if (!existsSync(root)) continue;
        const repos = findRepos(root, 3);
        for (const repo of repos) {
          await collectFromRepo(repo);
          if (collected.length >= 20) break; // cap to avoid slow scans
        }
        if (collected.length >= 20) break;
      }

      if (collected.length > 0) {
        let cfgUpdated = false;
        let cfgRefreshed = loadConfig();

        if (!cfgRefreshed.user.primary?.email) {
          const first = collected[0]!;
          await updateConfig("user.primary.email", first.email);
          if (first.name) await updateConfig("user.primary.name", first.name);
          cfgUpdated = true;
        } else if (!cfgRefreshed.user.primary.name) {
          const withName = collected.find(c => c.name);
          if (withName) {
            await updateConfig("user.primary.name", withName.name);
            cfgUpdated = true;
          }
        }

        const finalPrimary = loadConfig().user.primary?.email;

        if (finalPrimary) {
          for (const c of collected) {
            if (c.email.toLowerCase() === finalPrimary.toLowerCase()) continue;
            try {
              writeNote(opts.db, "onboarding:git", {
                type: "alias",
                text: `${c.email} = ${finalPrimary}`,
                aliasMeta: {
                  scope: "user",
                  primary: finalPrimary,
                  alias_kind: "email",
                  alias_value: c.email,
                },
              });
            } catch {
              // dedup or unknown refs — non-fatal
            }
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

        actions.push(cfgUpdated
          ? `primary set + ${collected.length} email(s) collected + user.md written`
          : `${collected.length} email(s) collected + user.md refreshed`);
      } else {
        actions.push("identity: no git config found in any root");
      }
    } catch (e) {
      actions.push(`identity seed skipped: ${e instanceof Error ? e.message : String(e)}`);
    }

    return {
      ok: true,
      source: "git",
      actions,
      message: `connected. sources.git.roots = [${valid.join(", ")}]`,
    };
  }

  // Neither flag — help.
  return {
    ok: true,
    source: "git",
    actions: ["help"],
    message: HELP_TEXT,
  };
}

export async function disconnect(opts: {
  home: string;
  db: import("bun:sqlite").Database;
  cfg: import("../../config").EngramConfig;
  flags?: Record<string, unknown>;
}): Promise<ConnectResult> {
  // Suppress unused param warning without changing public shape.
  void opts;
  const actions: string[] = [];
  try {
    await removeConfigKey("sources.git.roots");
    actions.push("removed config");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      source: "git",
      actions,
      message: `config removal failed: ${msg}`,
      error: msg,
    };
  }
  await updateConfig("sources.git.connected", false);
  return {
    ok: true,
    source: "git",
    actions,
    message: "removed sources.git.roots",
  };
}

