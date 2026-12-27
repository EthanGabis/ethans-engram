// engram install-hook / uninstall-hook
//
// Wires up snapshot injection for whichever agent host the user is running,
// without requiring them to hand-edit JSON. Three paths:
//
//   1. Claude Code with plugin already installed    → "plugin" (no-op)
//   2. Claude Code without plugin                   → "settings-json" merge
//   3. Codex / Cursor / unknown                     → "instructions-only"
//
// The settings-json merge is idempotent: repeated runs detect the existing
// `engram snapshot` entry by substring and skip. Uninstall removes any hook
// whose command contains `engram snapshot`.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  readdirSync,
  rmSync,
  statSync,
  copyFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type InstallHostName = "claude-code" | "codex" | "cursor" | "openclaw" | "auto";

export interface InstallHookFlags {
  host?: InstallHostName;
  uninstall?: boolean;
  dryRun?: boolean;
  /** Override $HOME for tests. */
  _homeOverride?: string;
  /** Override openclaw shell-out for tests. */
  _openclawShell?: OpenclawShell;
  /** Override openclaw plugin source dir for tests. */
  _openclawPluginDir?: string;
}

export interface InstallHookResult {
  ok: boolean;
  host: string;
  mode: "plugin" | "settings-json" | "instructions-only" | "openclaw-dir" | "uninstalled";
  changed: string[];
  message: string;
}

const HOOK_COMMAND = "engram snapshot --hook-json --max-tokens 8000";
const SESSION_START_MATCHER = "startup|clear|compact";
const HOOK_TIMEOUT = 5;

const AGENTS_MD_BODY = `# engram

If you have a shell, run \`engram snapshot\` at the start of a new context
window. Inject the output as system context before the user's first turn.
`;

// ---------- path helpers (all take homeDir so tests can inject) ----------

function claudeDir(homeDir: string): string {
  return join(homeDir, ".claude");
}

function settingsPath(homeDir: string): string {
  return join(claudeDir(homeDir), "settings.json");
}

function installedPluginsJsonPath(homeDir: string): string {
  return join(claudeDir(homeDir), "plugins", "installed_plugins.json");
}

function pluginCacheDir(homeDir: string): string {
  return join(claudeDir(homeDir), "plugins", "cache");
}

function agentsMdPath(homeDir: string): string {
  return join(homeDir, ".engram", "AGENTS.md");
}

// ---------- host detection ----------

function detectHost(
  homeDir: string,
): "claude-code" | "codex" | "cursor" | "openclaw" | "unknown" {
  if (existsSync(claudeDir(homeDir))) return "claude-code";
  if (existsSync(join(homeDir, ".openclaw"))) return "openclaw";
  if (existsSync(join(homeDir, ".codex"))) return "codex";
  if (existsSync(join(homeDir, ".cursor"))) return "cursor";
  return "unknown";
}

export function isEngramPluginInstalled(homeDir: string): boolean {
  // Primary: installed_plugins.json lists { name: "engram", ... } somewhere.
  const jsonPath = installedPluginsJsonPath(homeDir);
  if (existsSync(jsonPath)) {
    try {
      const raw = readFileSync(jsonPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (findEngramEntry(parsed)) return true;
    } catch {
      // Unreadable / malformed — fall through to the glob fallback.
    }
  }

  // Fallback: a plugin cache path contains a dir named "engram".
  // Shape: ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/
  const cacheDir = pluginCacheDir(homeDir);
  if (existsSync(cacheDir)) {
    try {
      for (const marketplace of readdirSync(cacheDir)) {
        const mktDir = join(cacheDir, marketplace);
        if (!isDir(mktDir)) continue;
        for (const plugin of readdirSync(mktDir)) {
          if (plugin !== "engram") continue;
          const pluginDir = join(mktDir, plugin);
          if (!isDir(pluginDir)) continue;
          // Require at least one version subdir to count it as "installed".
          const versions = readdirSync(pluginDir).filter((v) => isDir(join(pluginDir, v)));
          if (versions.length > 0) return true;
        }
      }
    } catch {
      // If the cache dir disappears mid-scan, treat as not-installed.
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
  // Common shapes:
  //   [{ name: "engram", ... }]
  //   { plugins: [{ name: "engram" }] }
  //   { "engram@engram": { ... } }   — key contains "engram"
  if (typeof obj.name === "string" && obj.name === "engram") return true;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k === "string" && /(^|[@/])engram($|[@/])/i.test(k)) return true;
    if (findEngramEntry(v)) return true;
  }
  return false;
}

// ---------- settings.json merge helpers ----------

interface HookEntry {
  matcher?: string;
  hooks: Array<{ type: string; command: string; timeout?: number }>;
}

interface SettingsJson {
  hooks?: {
    SessionStart?: HookEntry[];
    PreCompact?: HookEntry[];
    [k: string]: HookEntry[] | undefined;
  };
  [k: string]: unknown;
}

type ReadSettingsResult =
  | { ok: true; settings: SettingsJson }
  | { ok: false; error: string };

function readSettings(path: string): ReadSettingsResult {
  if (!existsSync(path)) return { ok: true, settings: {} };
  const raw = readFileSync(path, "utf-8");
  if (!raw.trim()) return { ok: true, settings: {} };
  try {
    return { ok: true, settings: JSON.parse(raw) as SettingsJson };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg };
  }
}

function corruptSettingsResult(
  path: string,
  parseError: string,
  uninstall: boolean,
): InstallHookResult {
  return {
    ok: false,
    host: "claude-code",
    mode: uninstall ? "uninstalled" : "settings-json",
    changed: [],
    message: `settings.json at ${path} is not valid JSON. Fix or move the file, then re-run. Parse error: ${parseError}`,
  };
}

function atomicWriteJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
    renameSync(tmp, path);
  } catch (e) {
    // Clean up the stale tmp file so retries don't see half-written JSON.
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch {}
    }
    throw e;
  }
}

function hasEngramSnapshotCommand(entry: HookEntry): boolean {
  return entry.hooks.some((h) => typeof h.command === "string" && h.command.includes("engram snapshot"));
}

/**
 * Merge engram hook entries into settings.json. Idempotent: if any existing
 * entry already runs `engram snapshot`, we skip adding a duplicate.
 * Returns `{ changed: true }` if the object was mutated.
 */
function mergeInstallHooks(settings: SettingsJson): { changed: boolean } {
  let changed = false;
  if (!settings.hooks) {
    settings.hooks = {};
    changed = true;
  }
  const hooks = settings.hooks;

  // SessionStart — matched on startup|clear|compact
  if (!Array.isArray(hooks.SessionStart)) {
    hooks.SessionStart = [];
    changed = true;
  }
  if (!hooks.SessionStart.some(hasEngramSnapshotCommand)) {
    hooks.SessionStart.push({
      matcher: SESSION_START_MATCHER,
      hooks: [{ type: "command", command: HOOK_COMMAND, timeout: HOOK_TIMEOUT }],
    });
    changed = true;
  }

  // PreCompact — no matcher (fires unconditionally)
  if (!Array.isArray(hooks.PreCompact)) {
    hooks.PreCompact = [];
    changed = true;
  }
  if (!hooks.PreCompact.some(hasEngramSnapshotCommand)) {
    hooks.PreCompact.push({
      hooks: [{ type: "command", command: HOOK_COMMAND, timeout: HOOK_TIMEOUT }],
    });
    changed = true;
  }

  return { changed };
}

/**
 * Remove engram snapshot hooks from settings.json. If an array becomes empty
 * we delete the key; if `hooks` becomes empty we delete that too. Returns the
 * list of hook keys we touched.
 */
function mergeUninstallHooks(settings: SettingsJson): { changed: boolean } {
  if (!settings.hooks) return { changed: false };
  let changed = false;
  for (const key of Object.keys(settings.hooks)) {
    const arr = settings.hooks[key];
    if (!Array.isArray(arr)) continue;
    const filtered = arr.filter((entry) => !hasEngramSnapshotCommand(entry));
    if (filtered.length !== arr.length) {
      changed = true;
      if (filtered.length === 0) {
        delete settings.hooks[key];
      } else {
        settings.hooks[key] = filtered;
      }
    }
  }
  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
    changed = true;
  }
  return { changed };
}

// ---------- AGENTS.md ----------

function writeAgentsMd(homeDir: string): string {
  const path = agentsMdPath(homeDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, AGENTS_MD_BODY);
  return path;
}

// ---------- openclaw branch ----------
//
// OpenClaw uses a per-hook directory layout at ~/.openclaw/hooks/<name>/
// and a companion `openclaw hooks enable/disable <name>` command that
// toggles the hook's entry in its own config file. We shell out for the
// enable/disable to avoid depending on the openclaw JSON5 format here.

const OPENCLAW_HOOK_NAME = "engram-snapshot";

function openclawHookDir(homeDir: string): string {
  return join(homeDir, ".openclaw", "hooks", OPENCLAW_HOOK_NAME);
}

function pluginSourceDir(): string {
  // install-hook.ts lives at src/cli/commands/install-hook.ts → 3 levels up
  // reaches the repo root where `plugins/` lives.
  return join(import.meta.dir, "..", "..", "..", "plugins", "openclaw");
}

/** Pluggable seam for tests — lets us stub out shell-out without mocking node:child_process. */
export interface OpenclawShell {
  which(bin: string): Promise<boolean>;
  enable(hookName: string): Promise<{ stdout: string; stderr: string }>;
  disable(hookName: string): Promise<{ stdout: string; stderr: string }>;
}

const defaultOpenclawShell: OpenclawShell = {
  async which(bin) {
    try {
      await execFileAsync("which", [bin]);
      return true;
    } catch {
      return false;
    }
  },
  async enable(hookName) {
    return execFileAsync("openclaw", ["hooks", "enable", hookName]);
  },
  async disable(hookName) {
    return execFileAsync("openclaw", ["hooks", "disable", hookName]);
  },
};

interface OpenclawOpts {
  homeDir: string;
  dryRun: boolean;
  /** Optional override for tests. */
  _shell?: OpenclawShell;
  /** Optional override for tests — lets tests point at a fake source dir. */
  _pluginSourceDir?: string;
}

async function installOpenclaw(opts: OpenclawOpts): Promise<InstallHookResult> {
  const { homeDir, dryRun } = opts;
  const shell = opts._shell ?? defaultOpenclawShell;
  const sourceDir = opts._pluginSourceDir ?? pluginSourceDir();
  const targetDir = openclawHookDir(homeDir);
  const targetHook = join(targetDir, "HOOK.md");
  const targetHandler = join(targetDir, "handler.js");

  if (!(await shell.which("openclaw"))) {
    return {
      ok: false,
      host: "openclaw",
      mode: "openclaw-dir",
      changed: [],
      message: "openclaw binary not on PATH — install OpenClaw first",
    };
  }

  const changedPaths: string[] = [targetHook, targetHandler];

  if (dryRun) {
    return {
      ok: true,
      host: "openclaw",
      mode: "openclaw-dir",
      changed: changedPaths,
      message: `would install engram-snapshot → ${targetDir} and run \`openclaw hooks enable ${OPENCLAW_HOOK_NAME}\``,
    };
  }

  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(sourceDir, "HOOK.md"), targetHook);
  copyFileSync(join(sourceDir, "handler.js"), targetHandler);

  try {
    await shell.enable(OPENCLAW_HOOK_NAME);
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const streams = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    const detail = streams || e.message || String(err);
    return {
      ok: false,
      host: "openclaw",
      mode: "openclaw-dir",
      changed: changedPaths,
      message: `openclaw hooks enable ${OPENCLAW_HOOK_NAME} failed: ${detail}`,
    };
  }

  return {
    ok: true,
    host: "openclaw",
    mode: "openclaw-dir",
    changed: changedPaths,
    message:
      `installed engram-snapshot → ${targetDir}. ` +
      `Restart the OpenClaw gateway for the hook to take effect (hooks don't hot-reload).`,
  };
}

async function uninstallOpenclaw(opts: OpenclawOpts): Promise<InstallHookResult> {
  const { homeDir, dryRun } = opts;
  const shell = opts._shell ?? defaultOpenclawShell;
  const targetDir = openclawHookDir(homeDir);

  // Best-effort disable — the binary may already be gone, the hook may already
  // be disabled, etc. Proceed to dir removal regardless.
  try {
    await shell.disable(OPENCLAW_HOOK_NAME);
  } catch {
    // swallow — uninstall is best-effort
  }

  const existed = existsSync(targetDir);
  if (!dryRun && existed) {
    rmSync(targetDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    host: "openclaw",
    mode: "uninstalled",
    changed: existed ? [targetDir] : [],
    message: existed
      ? dryRun
        ? `would remove ${targetDir} and run \`openclaw hooks disable ${OPENCLAW_HOOK_NAME}\``
        : `removed engram-snapshot from ${targetDir}`
      : `no engram-snapshot hook dir at ${targetDir} — nothing to uninstall`,
  };
}

// ---------- main entry ----------

export async function runInstallHook(flags: InstallHookFlags): Promise<InstallHookResult> {
  const homeDir = flags._homeOverride ?? homedir();
  const requested: "claude-code" | "codex" | "cursor" | "openclaw" | "unknown" =
    flags.host && flags.host !== "auto" ? flags.host : detectHost(homeDir);
  const dryRun = Boolean(flags.dryRun);

  if (flags.uninstall) {
    return runUninstall(homeDir, requested, dryRun, {
      _shell: flags._openclawShell,
      _pluginSourceDir: flags._openclawPluginDir,
    });
  }

  return runInstall(homeDir, requested, dryRun, {
    _shell: flags._openclawShell,
    _pluginSourceDir: flags._openclawPluginDir,
  });
}

interface OpenclawOverrides {
  _shell?: OpenclawShell;
  _pluginSourceDir?: string;
}

async function runInstall(
  homeDir: string,
  host: string,
  dryRun: boolean,
  overrides: OpenclawOverrides = {},
): Promise<InstallHookResult> {
  if (host === "openclaw") {
    return installOpenclaw({
      homeDir,
      dryRun,
      _shell: overrides._shell,
      _pluginSourceDir: overrides._pluginSourceDir,
    });
  }
  if (host === "claude-code") {
    if (isEngramPluginInstalled(homeDir)) {
      return {
        ok: true,
        host,
        mode: "plugin",
        changed: [],
        message: "Claude Code plugin already manages the engram hook — nothing to do.",
      };
    }

    const sPath = settingsPath(homeDir);
    const read = readSettings(sPath);
    if (!read.ok) return corruptSettingsResult(sPath, read.error, false);
    const existing = read.settings;
    const beforeHasHooks = Boolean(existing.hooks);
    const snapshot: SettingsJson = JSON.parse(JSON.stringify(existing));
    const { changed } = mergeInstallHooks(snapshot);

    const changedPaths: string[] = [];
    const alreadyInstalled = !changed && beforeHasHooks;

    if (!dryRun) {
      if (changed) {
        atomicWriteJson(sPath, snapshot);
        changedPaths.push(sPath);
      }
      const agentsPath = writeAgentsMd(homeDir);
      changedPaths.push(agentsPath);
    } else {
      if (changed) changedPaths.push(sPath);
      changedPaths.push(agentsMdPath(homeDir));
    }

    const msg = alreadyInstalled
      ? `engram snapshot hook already installed at ${sPath}.`
      : dryRun
        ? `would install engram snapshot hook → ${sPath}`
        : `installed engram snapshot hook → ${sPath}`;
    return {
      ok: true,
      host,
      mode: "settings-json",
      changed: changedPaths,
      message: msg,
    };
  }

  // codex / cursor / unknown → instructions-only
  const changedPaths: string[] = [];
  if (!dryRun) {
    changedPaths.push(writeAgentsMd(homeDir));
  } else {
    changedPaths.push(agentsMdPath(homeDir));
  }
  const label = host === "unknown" ? "unknown host" : host;
  const msg =
    `No automatic hook wiring for ${label} — contract written to ${agentsMdPath(homeDir)}.\n\n` +
    AGENTS_MD_BODY.trim();
  return {
    ok: true,
    host,
    mode: "instructions-only",
    changed: changedPaths,
    message: msg,
  };
}

async function runUninstall(
  homeDir: string,
  host: string,
  dryRun: boolean,
  overrides: OpenclawOverrides = {},
): Promise<InstallHookResult> {
  if (host === "openclaw") {
    return uninstallOpenclaw({
      homeDir,
      dryRun,
      _shell: overrides._shell,
      _pluginSourceDir: overrides._pluginSourceDir,
    });
  }
  if (host === "claude-code") {
    if (isEngramPluginInstalled(homeDir)) {
      return {
        ok: true,
        host,
        mode: "plugin",
        changed: [],
        message: "plugin-managed — uninstall via `/plugin uninstall engram@engram` inside Claude Code",
      };
    }
    const sPath = settingsPath(homeDir);
    if (!existsSync(sPath)) {
      return {
        ok: true,
        host,
        mode: "uninstalled",
        changed: [],
        message: `no settings.json at ${sPath} — nothing to uninstall`,
      };
    }
    const read = readSettings(sPath);
    if (!read.ok) return corruptSettingsResult(sPath, read.error, true);
    const settings = read.settings;
    const snapshot: SettingsJson = JSON.parse(JSON.stringify(settings));
    const { changed } = mergeUninstallHooks(snapshot);
    const changedPaths: string[] = [];
    if (changed) {
      if (!dryRun) {
        atomicWriteJson(sPath, snapshot);
      }
      changedPaths.push(sPath);
    }
    const msg = changed
      ? dryRun
        ? `would remove engram snapshot hook from ${sPath}`
        : `removed engram snapshot hook from ${sPath}`
      : `no engram snapshot hook found in ${sPath}`;
    return {
      ok: true,
      host,
      mode: "uninstalled",
      changed: changedPaths,
      message: msg,
    };
  }

  // codex / cursor / unknown — AGENTS.md stays (it's info, not a hook).
  return {
    ok: true,
    host,
    mode: "uninstalled",
    changed: [],
    message: `no hook wiring to remove for ${host === "unknown" ? "unknown host" : host}. ${agentsMdPath(homeDir)} left in place.`,
  };
}
