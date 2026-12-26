// Water filter for agent-facing read surfaces.
//
// Masks the user's own phone number at the final return of every agent-facing read
// surface (tree / search / note / snapshot views).
//
// `redactSecrets` is a SEPARATE pure function for scrubbing PII/secrets out of
// narration INPUT (atom items) BEFORE the LLM sees them. It is NOT for
// agent-facing read surfaces — use `redact` for those. Applied
// inside `clean()` in src/narrate/atom-render.ts so every atom item is scrubbed
// regardless of source.

import { loadConfig } from "../config";

// ---------------------------------------------------------------------------
// Phone masking — strip the USER'S OWN configured phone from agent-facing text.
//
// A bare E.164 number (e.g. `972500000123`) baked into narration prose can
// reach the agent. This masks ONLY the
// configured user phone — not arbitrary digit strings — so false-positive
// masking of SHAs, counts, and port numbers is impossible.
//
// Variants masked (example phone: +972500000123 with country code 972):
//   (a) International with + : +972500000123
//   (b) International bare  : 972500000123
//   (c) National (0-prefix) : 0500000123   (CC stripped, leading 0 prepended)
//
// If no phone is configured, this is a no-op. The result is «phone».
// ---------------------------------------------------------------------------

/**
 * Build the exact literal variants of `phone` that might appear in prose and
 * return them sorted longest-first so longer variants match before shorter ones
 * prevent partial replacement. Returns `[]` when `phone` is empty/undefined.
 *
 * Accepts phones with or without a leading `+`. Country codes we know how to
 * strip for a national form: any leading 1–3 digit CC. We only attempt the
 * national form when the CC is unambiguous — specifically when the phone (with
 * CC) is long enough that stripping the CC leaves at least 7 digits (avoids
 * turning a short test number into a junk string).
 */
function phoneVariants(phone: string | undefined | null): string[] {
  if (!phone) return [];
  // Strip a leading '+' if present to get pure digits.
  const digits = phone.replace(/^\+/, "");
  if (!/^\d{7,15}$/.test(digits)) return [];

  const variants: string[] = [
    `+${digits}`, // E.164 with +
    digits,       // E.164 bare digits
  ];

  // National form: try CCs of 1, 2, 3 digits. Use whichever leaves 7–12
  // digits for the subscriber number (heuristic but avoids mangling short
  // numbers). We take the LONGEST CC match (3 > 2 > 1) so e.g. 972 beats 97.
  for (const ccLen of [3, 2, 1]) {
    const cc = digits.slice(0, ccLen);
    const subscriber = digits.slice(ccLen);
    if (subscriber.length >= 7 && subscriber.length <= 12) {
      variants.push(`0${subscriber}`);
      break; // only one national form — longest CC wins
    }
    void cc; // appease linter
  }

  // Sort longest-first so the +prefix form is tried before the bare digits
  // form (avoids a "replaced-prefix" leaving a dangling extra digit).
  return [...new Set(variants)].sort((a, b) => b.length - a.length);
}

/** Mask every variant of the user's configured phone in `text` → «phone».
 *  Pure function; accepts the phone string directly for testability. */
export function maskPhone(text: string, phone: string | undefined | null): string {
  if (!text || !phone) return text;
  const variants = phoneVariants(phone);
  let out = text;
  for (const v of variants) {
    // Word boundary on both sides so we don't clobber a longer digit string
    // that merely starts with the phone digits (e.g. a SHA that starts with 972…).
    // Use a literal regex with word boundaries. The `\b` works for `+` prefix
    // because `+` is not a word character, so `\b` before `+972…` fires when
    // preceded by a word char (digit/letter), and `\b` after the digits fires
    // when the digits end at a non-word char.
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${escaped}\\b`, "g"), "«phone»");
  }
  return out;
}

// Email and commit text is written by other people. Terminal escape codes can hide or replace
// output, and Unicode tag characters carry text that a person cannot see but a model can read.
const INVISIBLE_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]|[\u{E0000}-\u{E007F}]/gu;

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_RE, "");
}

/** Redact one rendered surface. Call it at the single top-level return. */
export function redact(text: string): string {
  return maskPhone(stripInvisible(text), loadConfig().user?.primary?.phone);
}

// ---------------------------------------------------------------------------
// redactSecrets — scrub PII/secrets from narration INPUT (not read surfaces)
// ---------------------------------------------------------------------------
// Used inside clean() in src/narrate/atom-render.ts so every atom item is
// scrubbed before the LLM sees it. SHAPE-BASED only — a secret with an
// UNAMBIGUOUS shape, so the match can't collide with real content.
//
//   - E.164 phones    → "his phone number"
//
// 2026-06-04: DROPPED the pairing-code + bank-details patterns. Those secrets
// have NO reliable shape, so content-matching them was brittle (the pairing
// regex mangled "code review"; the bank pattern was a Hebrew-only one-off).
// Shapeless secrets (one-time / 2FA codes) are handled by SOURCE instead —
// sender-gated in renderGmail (atom-render.ts), not by a content pattern.
//
// DOES NOT touch: commit SHAs, file paths, PR ids (#NNN), plain numbers.
// ---------------------------------------------------------------------------

// E.164: leading + then 10-15 digits. Word boundary on right so we don't match
// +97250000012SUFFIX.
const SECRETS_PHONE_RE = /\+\d{10,15}\b/g;

/** Scrub shape-based PII tokens (phone) from a plain-text string before
 *  passing it to the narrator LLM. Pure function — no I/O. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text.replace(SECRETS_PHONE_RE, "his phone number");
}

// ---------------------------------------------------------------------------
// stripTrackingUrls — replace raw web links with just their domain
// ---------------------------------------------------------------------------
// Days/atoms paste 200-char tracking/redirect URLs (tracking.inflection.io/…,
// linkedin.com/…?midToken=…) — gibberish to a reader. The base prompt says not
// to, and the model ignores it, so we strip mechanically. A web link has an
// UNAMBIGUOUS shape (starts with http(s)://) — nothing else in the content does
// (file paths, commit SHAs, code, local file:// refs don't), so it can't
// misfire. Keeps the DOMAIN (human-meaningful — "linkedin.com" tells you what it
// was), drops the path + query. Same family as redactSecrets; both run in clean().
const WEB_URL_RE = /https?:\/\/(?:www\.)?([^\/\s?#:"'<>)\]]+)[^\s"'<>)\]]*/gi;

/** Replace every http(s) URL with its bare domain. Pure function. */
export function stripTrackingUrls(text: string): string {
  if (!text) return text;
  return text.replace(WEB_URL_RE, (_m, host: string) => host.replace(/[.,;:]+$/, ""));
}
