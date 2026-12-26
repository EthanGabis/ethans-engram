import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import type { UserIdentity, UserAlias } from "../types";

interface AliasNotePayload {
  scope?: string;
  primary?: string;
  alias_kind?: "email" | "name";
  alias_value?: string;
  display_name?: string;
  note_id?: string;
}

/**
 * Read the user's identity from config primary + note_alias events
 * with scope='user' linking back to that primary. Returns null when
 * no primary is set in config (cold-start state).
 *
 * Aliases ordered by ts ASC; on duplicate (same kind+value), earliest wins.
 */
export function getUserIdentity(db: Database): UserIdentity | null {
  // Phase 1→2 bridge: config interface doesn't have user.primary yet; cast to any.
  const cfg = (() => {
    try { return loadConfig() as any; } catch { return null; }
  })();
  if (!cfg?.user?.primary?.email) return null;

  const primaryEmail = String(cfg.user.primary.email).toLowerCase();
  const primaryName = cfg.user.primary.name as string | undefined;

  const aliases: UserAlias[] = [];
  const rows = db
    .query(
      `SELECT id, ts, payload FROM raw_events
       WHERE type = 'note_alias'
       ORDER BY ts ASC`,
    )
    .all() as Array<{ id: number; ts: number; payload: string }>;

  const seen = new Set<string>();
  seen.add(`email:${primaryEmail}`);
  if (primaryName) seen.add(`name:${primaryName.toLowerCase()}`);

  for (const row of rows) {
    let p: AliasNotePayload;
    try { p = JSON.parse(row.payload) as AliasNotePayload; } catch { continue; }
    if (p.scope !== "user") continue;
    if (!p.primary || p.primary.toLowerCase() !== primaryEmail) continue;
    if (!p.alias_value || !p.alias_kind) continue;
    const key = `${p.alias_kind}:${p.alias_value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push({
      kind: p.alias_kind,
      value: p.alias_value,
      source: "note",
      ts: row.ts,
      note_id: p.note_id,
    });
  }

  return {
    primary: { email: cfg.user.primary.email, name: primaryName },
    aliases,
  };
}

/** Convenience: union of primary email + email-kind aliases as a lowercase Set. */
export function userEmailSet(id: UserIdentity): Set<string> {
  const s = new Set<string>([id.primary.email.toLowerCase()]);
  for (const a of id.aliases) {
    if (a.kind === "email") s.add(a.value.toLowerCase());
  }
  return s;
}

/**
 * Render a UserIdentity as a minimal markdown block. Describes the journal
 * keeper by name and lists their email addresses without any voice-substitution
 * instruction — the system prompt rule handles voice. Stays minimal on
 * purpose: name + aliases. Anything richer is up to the user via manual
 * override at ~/.engram/user.md.
 */
export function renderUserMarkdown(id: UserIdentity): string {
  const lines: string[] = [];
  const display = id.primary.name ?? id.primary.email;
  // Single bolded name reference — the system prompt rule points at this line.
  // Keeping the name to ONE mention reduces the linguistic gravity that pushes
  // the model toward Vince-centric prose at the cost of substance density.
  lines.push(`# Journal-keeper: **${display}**`);
  lines.push("");
  lines.push(`Email addresses:`);
  lines.push(`- ${id.primary.email}  (primary)`);
  for (const a of id.aliases) {
    if (a.kind === "email") lines.push(`- ${a.value}`);
  }
  return lines.join("\n");
}

/** Path resolution mirrors src/dotenv.ts: ENGRAM_HOME env var (test override) else homedir(). */
export function userMarkdownPath(): string {
  const home = process.env.ENGRAM_HOME ?? homedir();
  return join(home, ".engram", "user.md");
}

/**
 * Returns override file content if present + non-empty, else auto-rendered
 * identity, else null when no identity exists at all.
 */
export function loadUserMarkdown(db: Database): string | null {
  const path = userMarkdownPath();
  if (existsSync(path)) {
    try {
      const body = readFileSync(path, "utf-8").trim();
      if (body.length > 0) return body;
    } catch {
      // fall through
    }
  }
  const id = getUserIdentity(db);
  if (!id) return null;
  return renderUserMarkdown(id);
}
