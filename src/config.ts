// Engram config. Single source of truth for user-specific settings.
// Loaded from ~/.engram/config.json (or $ENGRAM_CONFIG env var).
// Sensible defaults when missing so "just works" on fresh machines.

import { DEFAULT_NARRATOR_MODEL } from "./narrate/default-model";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

export type FilterRuleMatch =
  | { kind: "sender_email"; value: string }
  | { kind: "sender_domain"; value: string }
  | { kind: "list_id"; value: string };

export interface FilterRule {
  source: "gmail";
  match: FilterRuleMatch;
  added_ts: number;
  reason?: string;
}

export interface FilterDismissed {
  source: string;
  conversation_key: string;
  dismissed_ts: number;
}

export interface EngramConfig {
  user: {
    primary?: {
      email: string;
      phone?: string;
      name?: string;
    };
    timezone: string; // IANA, e.g. "Asia/Jerusalem", "America/Los_Angeles"
  };
  user_actor?: string; // subject id for the human in Claude transcripts (default "user")
  model: string; // Ollama model, default in narrate/default-model.ts
  ollama_host: string;
  daemon?: {
    poll_interval_sec?: number; // default 300
    catchup_days?: number;      // default 30
  };
  sources: {
    claude?: { path?: string; connected?: boolean };
    codex?: { path?: string; connected?: boolean };
    git?: { roots?: string[]; connected?: boolean };
    gmail?: {
      mode?: "imap" | "fixture";
      fixture_path?: string;
      folder?: string;
      connected?: boolean;
    };
    calendar?: { ical_url?: string; connected?: boolean };
    openclaw?: { path?: string; connected?: boolean };
  };
  meta?: {
    connected_migration_v1?: number; // unix seconds; sentinel for grandfather migration
  };
  filter_rules?: FilterRule[];
  filter_dismissed?: FilterDismissed[];
  /** Max chars available for reading a single tree node (default 2500). */
  read_budget?: number;
  /** Max chars injected into the session-start hook context (default 8000). */
  injection_budget?: number;
}

export function getDaemonConfig(cfg: EngramConfig): { poll_interval_sec: number; catchup_days: number } {
  return {
    poll_interval_sec: cfg.daemon?.poll_interval_sec ?? 300,
    catchup_days: cfg.daemon?.catchup_days ?? 30,
  };
}

export const DEFAULT_CONFIG: EngramConfig = {
  user: {
    timezone: "UTC",
  },
  user_actor: "user",
  model: DEFAULT_NARRATOR_MODEL,
  ollama_host: "http://127.0.0.1:11434",
  sources: {
    claude: { path: join(homedir(), ".claude", "projects") },
    codex: { path: join(homedir(), ".codex") },
    git: { roots: [join(homedir(), "Desktop", "Projects")] },
    openclaw: { path: join(homedir(), ".openclaw", "agents") },
  },
  read_budget: 2500,
  injection_budget: 8000,
};

export function configPath(): string {
  return process.env.ENGRAM_CONFIG ?? join(homedir(), ".engram", "config.json");
}

let cached: EngramConfig | null = null;

/** Test seam: drop the loadConfig cache so a test that swaps ENGRAM_CONFIG
 *  between cases picks up the new file. Production code never calls this. */
export function _resetConfigCacheForTest(): void {
  cached = null;
}

export function loadConfig(): EngramConfig {
  if (cached) return cached;
  const path = configPath();
  if (!existsSync(path)) {
    // Fresh install: no file → no migration. Return defaults; sentinel writing
    // requires a real file to exist so we never grandfather DEFAULT_CONFIG.
    const result: EngramConfig = DEFAULT_CONFIG;
    cached = result;
    return result;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    const migrated = applyConnectedMigration(parsed, path);
    const userMigrated = applyUserPrimaryMigration(migrated, path);
    const result: EngramConfig = { ...DEFAULT_CONFIG, ...userMigrated };
    cached = result;
    return result;
  } catch (e) {
    console.error(`warning: config at ${path} is invalid; using defaults.`);
    const result: EngramConfig = DEFAULT_CONFIG;
    cached = result;
    return result;
  }
}

// ---------------------------------------------------------------------------
// One-time grandfather migration: stamp `connected: true` on any source the
// user already had path/roots/url/creds for, so existing installs don't lose
// their sources when `configured` flips to deriving from `connected` only.
//
// Sentinel `meta.connected_migration_v1` makes this idempotent — once set,
// the migration is a no-op. Walks the parsed (raw) user file, NOT the merged
// DEFAULT_CONFIG, so a fresh user with no config keeps `connected: undefined`.
// ---------------------------------------------------------------------------

function gmailCredsExists(): boolean {
  const credsPath = process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram", "gmail.creds.json");
  return existsSync(credsPath);
}

function calendarCredsExists(): boolean {
  const credsPath = process.env.ENGRAM_CALENDAR_CREDS ?? join(homedir(), ".engram", "calendar.creds.json");
  return existsSync(credsPath);
}

function applyConnectedMigration(parsed: any, path: string): any {
  if (parsed?.meta?.connected_migration_v1 !== undefined) return parsed;
  const sources = (parsed?.sources && typeof parsed.sources === "object") ? parsed.sources : null;
  // Compute connected flags using the same predicates the old detectors used.
  const claudePath = sources?.claude?.path;
  const codexPath = sources?.codex?.path;
  const openclawPath = sources?.openclaw?.path;
  const gitRoots = sources?.git?.roots;
  const gmailFixture = sources?.gmail?.fixture_path;
  const calendarUrl = sources?.calendar?.ical_url;

  const flags = {
    claude: typeof claudePath === "string" && claudePath.length > 0,
    codex: typeof codexPath === "string" && codexPath.length > 0,
    openclaw: typeof openclawPath === "string" && openclawPath.length > 0,
    git: Array.isArray(gitRoots) && gitRoots.length > 0,
    gmail: gmailCredsExists() || (typeof gmailFixture === "string" && gmailFixture.length > 0),
    calendar: calendarCredsExists() || (typeof calendarUrl === "string" && calendarUrl.length > 0),
  };

  // Build the patched object. Mutate a clone so we don't disturb the caller's
  // parsed value if persistence later throws. Only set `connected: true` —
  // never overwrite to false, since an explicit user disconnect would have
  // already cleared the flag and we don't want to revive it.
  const next = { ...parsed };
  next.sources = { ...(parsed.sources ?? {}) };
  for (const [name, on] of Object.entries(flags)) {
    if (!on) continue;
    next.sources[name] = { ...(next.sources[name] ?? {}), connected: true };
  }
  next.meta = { ...(parsed.meta ?? {}), connected_migration_v1: Math.floor(Date.now() / 1000) };

  // Atomic persist under the same lockfile pattern as updateConfig. The lock
  // is acquired synchronously here to keep loadConfig sync; we don't need
  // back-off because a contended migration is rare and the next caller
  // re-reads the now-migrated file. If write fails, sentinel never lands and
  // the next loadConfig retries — see crash-safety test.
  try {
    persistMigratedSync(path, next);
  } catch {
    // Migration write failed (lock contention, disk error, etc.). Return the
    // in-memory patched object so this load sees the right `configured` state,
    // but skip caching the sentinel so the next load retries persistence.
    return next;
  }
  return next;
}

// ---------------------------------------------------------------------------
// One-time user-shape migration: collapse legacy `user.emails: string[]` +
// `user.name?: string` into a single `user.primary: { email, name? }`. Only
// `emails[0]` is auto-promoted; `emails[1..]` are NOT auto-converted to
// alias notes (would require DB access — user re-runs `engram connect <source>`
// to re-capture those). Idempotent: no-op if `user.primary` is already set
// or `user.emails` is undefined.
// ---------------------------------------------------------------------------

function applyUserPrimaryMigration(parsed: any, path: string): any {
  const user = parsed?.user;
  if (!user || typeof user !== "object") return parsed;
  // Already migrated, or never had legacy shape — no-op.
  if (user.primary !== undefined) return parsed;
  if (!Array.isArray(user.emails)) return parsed;

  const next = { ...parsed, user: { ...user } };
  const firstEmail = user.emails[0];
  if (typeof firstEmail === "string" && firstEmail.length > 0) {
    const primary: { email: string; name?: string } = { email: firstEmail };
    if (typeof user.name === "string" && user.name.length > 0) {
      primary.name = user.name;
    }
    next.user.primary = primary;
  }
  delete next.user.emails;
  delete next.user.name;

  try {
    persistMigratedSync(path, next);
  } catch {
    // Persist failed (lock contention, disk error). Return in-memory patched
    // object so this load sees the right shape; next loadConfig will retry
    // the on-disk rewrite.
    return next;
  }
  return next;
}

function persistMigratedSync(path: string, data: unknown): void {
  // Synchronous lock + atomic write. loadConfig is sync, so we can't use the
  // async withConfigLock helper. On EEXIST we bail; the next loadConfig will
  // retry persistence (sentinel still absent in-file). Worst case: a few
  // extra retries until contention clears. Crash safety: if atomicWriteJson
  // throws, the lockfile is still released by the finally block.
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  try {
    atomicWriteJson(path, data);
  } finally {
    try { unlinkSync(lockPath); } catch {}
  }
}

export function saveConfig(cfg: EngramConfig): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2));
  cached = cfg;
}

export function resetConfigCache(): void {
  cached = null;
}

// ---------------------------------------------------------------------------
// Dotted-path mutation helpers. Canonical write path for config changes from
// onboarding/connect commands. Inline config writes elsewhere in the codebase
// are forbidden.
//
// Concurrency model: single-writer via exclusive lockfile at <path>.lock.
// Multiple parallel callers block on the lock; last-writer-wins semantics
// with no partial writes (atomic tmp+rename). Each call does full
// read-modify-write under the lock, so keys set concurrently all land.
// ---------------------------------------------------------------------------

const LOCK_RETRY_MS = 25;
const LOCK_MAX_WAIT_MS = 10_000;

async function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}

async function acquireLock(lockPath: string): Promise<() => void> {
  const start = Date.now();
  while (true) {
    try {
      // mode wx = exclusive create; throws EEXIST if lockfile already present.
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return () => {
        try { unlinkSync(lockPath); } catch {}
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      if (Date.now() - start > LOCK_MAX_WAIT_MS) {
        // Stale lock fallback: forcibly steal after max wait. Prevents
        // deadlock if a previous writer crashed and left the lockfile.
        try { unlinkSync(lockPath); } catch {}
      } else {
        await sleep(LOCK_RETRY_MS);
      }
    }
  }
}

function atomicWriteJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, path);
}

function readRawConfig(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, any>;
  } catch {
    return {};
  }
}

function setDottedPath(obj: Record<string, any>, key: string, value: unknown): void {
  const parts = key.split(".");
  let cur: Record<string, any> = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    const next = cur[part];
    if (next === null || next === undefined || typeof next !== "object" || Array.isArray(next)) {
      cur[part] = {};
    }
    cur = cur[part] as Record<string, any>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function deleteDottedPath(obj: Record<string, any>, key: string): void {
  const parts = key.split(".");
  const chain: Record<string, any>[] = [obj];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    const next = chain[chain.length - 1]![part];
    if (next === null || next === undefined || typeof next !== "object" || Array.isArray(next)) {
      return; // path doesn't exist; nothing to delete
    }
    chain.push(next as Record<string, any>);
  }
  const leaf = chain[chain.length - 1]!;
  const leafKey = parts[parts.length - 1]!;
  if (!(leafKey in leaf)) return;
  delete leaf[leafKey];
  // Prune now-empty parent objects from leaf back toward root.
  for (let i = chain.length - 1; i >= 1; i -= 1) {
    const node = chain[i]!;
    if (Object.keys(node).length > 0) break;
    const parent = chain[i - 1]!;
    const parentKey = parts[i - 1]!;
    delete parent[parentKey];
  }
}

async function withConfigLock<T>(fn: () => T): Promise<T> {
  const path = configPath();
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const release = await acquireLock(lockPath);
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * Set a value at a dotted path in `~/.engram/config.json` (or
 * `$ENGRAM_CONFIG`). Preserves existing keys, creates parent objects if
 * missing, writes atomically via tmp+rename, and serializes concurrent calls
 * via lockfile. Invalidates the `loadConfig()` cache.
 *
 * Example: `updateConfig("sources.openclaw.path", "/home/user/.openclaw")`.
 */
export async function updateConfig(key: string, value: unknown): Promise<void> {
  await withConfigLock(() => {
    const path = configPath();
    const raw = readRawConfig(path);
    setDottedPath(raw, key, value);
    atomicWriteJson(path, raw);
    cached = null;
  });
}

/**
 * Remove the value at a dotted path. Prunes empty parent objects back toward
 * the root. Silently no-ops if the path doesn't exist. Atomic + lock-serialized.
 */
export async function removeConfigKey(key: string): Promise<void> {
  await withConfigLock(() => {
    const path = configPath();
    if (!existsSync(path)) return;
    const raw = readRawConfig(path);
    deleteDottedPath(raw, key);
    atomicWriteJson(path, raw);
    cached = null;
  });
}

// ---------------------------------------------------------------------------
// Filter rule helpers. Canonical read/write path for filter_rules in config.
// All writes go through updateConfig so they inherit withConfigLock.
// ---------------------------------------------------------------------------

export function getFilterRules(cfg: EngramConfig): FilterRule[] {
  return cfg.filter_rules ?? [];
}

export function ruleKey(rule: FilterRule): string {
  // Normalize string values to lowercase for the key only — match logic also lowercases.
  const val = rule.match.value.toLowerCase();
  return `${rule.source}:${rule.match.kind}:${val}`;
}

/**
 * Append rules under the config lock. Reads fresh state inside the lock (not
 * the caller's snapshot) so concurrent daemon writes can't clobber.
 */
export async function addFilterRules(rules: FilterRule[]): Promise<void> {
  const cfg = loadConfig();
  const existing = cfg.filter_rules ?? [];
  const seen = new Set(existing.map(ruleKey));
  const novel = rules.filter((r) => !seen.has(ruleKey(r)));
  if (novel.length === 0) return;
  const next = [...existing, ...novel];
  await updateConfig("filter_rules", next);
}

export async function removeFilterRule(key: string): Promise<void> {
  const cfg = loadConfig();
  const filtered = (cfg.filter_rules ?? []).filter((r) => ruleKey(r) !== key);
  await updateConfig("filter_rules", filtered);
}

// ---------------------------------------------------------------------------
// Filter-dismissed helpers. `filter_dismissed` is the persistent "never
// re-surface this conversation in PENDING REVIEW" set — saying "no" to a
// drift candidate writes here; saying "yes" writes to filter_rules instead.
// All writes route through updateConfig so they share the same withConfigLock
// serialization as filter_rules (inline saveConfig is forbidden — see
// src/config.ts:234).
// ---------------------------------------------------------------------------

export function getFilterDismissed(cfg: EngramConfig): FilterDismissed[] {
  return cfg.filter_dismissed ?? [];
}

export function dismissedKey(d: FilterDismissed): string {
  return `${d.source}:${d.conversation_key.toLowerCase()}`;
}

export async function addFilterDismissed(items: FilterDismissed[]): Promise<void> {
  const cfg = loadConfig();
  const existing = cfg.filter_dismissed ?? [];
  const seen = new Set(existing.map(dismissedKey));
  const novel = items.filter((d) => !seen.has(dismissedKey(d)));
  if (novel.length === 0) return;
  await updateConfig("filter_dismissed", [...existing, ...novel]);
}

export async function removeFilterDismissed(key: string): Promise<void> {
  const cfg = loadConfig();
  const filtered = (cfg.filter_dismissed ?? []).filter((d) => dismissedKey(d) !== key);
  await updateConfig("filter_dismissed", filtered);
}

export function isDismissed(
  cfg: EngramConfig,
  source: string,
  conversationKey: string,
): boolean {
  const key = `${source}:${conversationKey.toLowerCase()}`;
  return (cfg.filter_dismissed ?? []).some((d) => dismissedKey(d) === key);
}
