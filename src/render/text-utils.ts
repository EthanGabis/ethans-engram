// Shared text helpers for verb-table renderers. Extracted from verb-table.ts
// so per-connector renderers (src/connectors/<source>/render.ts) can import
// them without inlining duplicates. The import from a connector's render.ts
// to verb-table.ts is type-only (`import type { Renderer }`) and erased at
// compile time — there is no value-level cycle, so this module sits cleanly
// at the bottom of the render layer.

import type { UserIdentity } from "../types";

/**
 * Resolve the journal-keeper's display name from the user identity.
 *
 * Returns `user.primary.name` (trimmed) if set, else the local-part of
 * `user.primary.email`, else `null` when no identity is available.
 *
 * Used by connector renderers to produce ACTIVE-shape prose with the
 * journal-keeper explicitly named (e.g., "Ethan sent email to Dana:
 * '...'"). When this returns null, callers should fall back to PASSIVE
 * / venue-as-subject prose since there's no actor name to use.
 *
 * Lifted from the local userName() helper that previously lived in
 * src/connectors/gmail/render.ts. Phase 2b refactors gmail and adds
 * the other 5 connector renderers to use this helper.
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

// Per-type truncation budgets. Longer than initial MVP because attention drift,
// not context size, is the bottleneck — we narrate short windows (ticks), so a
// few hundred chars per row is fine.
export const USER_CHARS = 320;
export const AGENT_CHARS = 460;

// Engram-source rollup row content can be much larger (the day's full
// narrative), so it needs a bigger budget than session/event rows.
export const ROLLUP_CHARS = 600;
