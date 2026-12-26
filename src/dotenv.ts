// Tiny dotenv loader for `~/.engram/.env`.
//
// Bun auto-loads `.env` from CWD only — never from arbitrary paths. Engram's
// install flow writes a per-user file at `~/.engram/.env` (e.g. ENGRAM_MODEL,
// OLLAMA_HOST), so the CLI/daemon must load it explicitly at startup or those
// values silently never apply.
//
// Semantics:
//   - shell env wins: only sets vars that are CURRENTLY UNSET (`process.env[k] ??= v`)
//   - missing file: silent no-op (fresh installs without `.env` are normal)
//   - parse errors / unreadable file: silent no-op (best-effort, never crash)
//   - comment lines (`#…`) and blank lines: skipped
//   - simple `KEY=VALUE` parsing; surrounding single/double quotes stripped
//   - trailing whitespace and inline `#…` comments outside quotes are NOT stripped
//     (KISS — engram's own writes use plain `KEY=VALUE\n`)
//
// Test override: `ENGRAM_HOME` env var, when set, replaces `homedir()` for the
// resolution path. This lets unit tests point at a tmpdir without polluting the
// real `~/.engram/.env`.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Resolve the path engram reads its `.env` from. */
export function dotenvPath(): string {
  const home = process.env.ENGRAM_HOME ?? homedir();
  return join(home, ".engram", ".env");
}

/**
 * Parse a `.env` file body into a plain key→value record.
 * Lines starting with `#` (after trimming) and blank lines are skipped.
 * Lines without `=` are skipped. Surrounding `"…"` or `'…'` quotes on the
 * value are stripped.
 */
export function parseDotEnv(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue; // no `=`, or `=` at position 0 (no key)
    const key = line.slice(0, eq).trim();
    if (key.length === 0) continue;
    let val = line.slice(eq + 1).trim();
    // Strip matching surrounding quotes.
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      if (val.length >= 2) val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Load `~/.engram/.env` (or `$ENGRAM_HOME/.engram/.env` when overridden) into
 * `process.env`. Existing env vars are preserved — shell-supplied values win
 * over file-supplied ones (override pattern).
 *
 * Returns the keys that were applied (for logging / tests). Empty array on
 * missing file or parse failure.
 */
export function loadDotEnv(): string[] {
  const path = dotenvPath();
  if (!existsSync(path)) return [];
  let body: string;
  try {
    body = readFileSync(path, "utf-8");
  } catch {
    return [];
  }
  let parsed: Record<string, string>;
  try {
    parsed = parseDotEnv(body);
  } catch {
    return [];
  }
  const applied: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
      applied.push(k);
    }
  }
  return applied;
}
