// Shared text helpers for the renderers in src/connectors/<source>/render.ts.

import type { UserIdentity } from "../types";

/**
 * The user's display name: `user.primary.name` (trimmed), else the part of `user.primary.email`
 * before the @, else `null`.
 *
 * Renderers use it to name the user ("Alice sent email to Dana: '...'"). On null they use a
 * sentence without the user as the subject.
 */
export function resolveJournalKeeper(user?: UserIdentity): string | null {
  if (!user) return null;
  if (user.primary.name && user.primary.name.trim()) {
    return user.primary.name.trim();
  }
  const email = user.primary.email;
  const at = email.indexOf("@");
  return at > 0 ? email.slice(0, at) : email;
}

export function trim(s: string, max = 100): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  // Trim at a word/separator boundary if we find one within the last ~30%
  // of the allowed length — avoids cutting mid-word when possible.
  const softStart = Math.floor(max * 0.7);
  const boundary = Math.max(
    cut.lastIndexOf(" "),
    cut.lastIndexOf("\n"),
    cut.lastIndexOf("—"),
    cut.lastIndexOf(". "),
    cut.lastIndexOf(", "),
  );
  if (boundary > softStart) return cut.slice(0, boundary).trimEnd() + "…";
  return cut + "…";
}

export function clean(s: string): string {
  // collapse whitespace; the narrator doesn't need layout noise
  return s.replace(/\s+/g, " ").trim();
}

// Length limits per event type. The model loses details in long rows, even when the context is large
// enough, so a few hundred characters per row.
export const USER_CHARS = 320;
export const AGENT_CHARS = 460;

// Engram-source rollup row content can be much larger (the day's full
// narrative), so it needs a bigger budget than session/event rows.
export const ROLLUP_CHARS = 600;
