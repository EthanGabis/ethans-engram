// Detection + parsing of claude message content that must NEVER be narrated:
// hook/system injections, user interrupts, and subagent protocol/spec traffic.
//
// Single source of truth (2026-06-04) so the teammate-wrapper regex + the
// noise rules don't drift across the three files that need them:
//   - src/events/predicates.ts        — affectsNarration() — the re-narration
//                                        + insert-cascade gate (LOAD-BEARING:
//                                        atoms are formed from existing
//                                        raw_events filtered here, service.ts).
//   - src/connectors/claude/normalize.ts — ingest-time drop (future ingests).
//   - src/narrate/atom-render.ts       — subagent attribution at render.
//
// Why content-based, not the transcript `isMeta` flag: isMeta cleanly marks
// hook/injected lines AT INGEST, but it is NOT persisted on the event, so the
// re-narration (which rebuilds atoms from stored raw_events) can only detect
// the noise by payload content. normalize.ts uses isMeta as a bonus; this
// module's isMachineNoise() is what actually drops the existing events.

// Subagent inter-agent message wrapper. BROADENED (2026-06-04) to tolerate
// extra attributes (color=, summary=, …) between teammate_id and the closing
// '>'. The prior `teammate_id="X">`-as-sole-attribute form missed 160/192 real
// wrappers, which then mis-rendered as `Ethan said: <teammate-message…>`
// (crediting a subagent's work to the journal-keeper).
const TEAMMATE_MSG_RE =
  /^<teammate-message\s+[^>]*?teammate_id="([^"]+)"[^>]*>\s*([\s\S]*?)(?:<\/teammate-message>\s*)?$/;

export interface TeammateMessage {
  teammateId: string;
  body: string;
}

/** Parse a `<teammate-message …>…</teammate-message>` wrapper. Returns null when
 *  the text is not a teammate message. Tolerates extra attributes on the tag. */
export function parseTeammateMessage(text: string): TeammateMessage | null {
  const m = text.match(TEAMMATE_MSG_RE);
  if (!m) return null;
  return { teammateId: m[1]!, body: m[2]!.trim() };
}

// Protocol envelopes (agent-team bookkeeping) carried inside a teammate body as
// JSON — shutdown requests, task assignments, idle notifications. Pure noise.
const PROTOCOL_TYPE_RE = /"type"\s*:\s*"(?:shutdown_request|task_assignment|idle[a-z_]*)"/;
// Spec briefs: a task assignment dictating steps to a subagent. These produced
// the "instruction narrated as DONE" fabrications, so they're dropped at the
// source (decided 2026-06-04). Markers are spec-specific (case-sensitive) to
// keep false-positives low — a substantive teammate REPORT is kept.
const SPEC_BRIEF_RE = /\bYou are (?:IMPLEMENTER|IMPL)\b|\bYour task is Task\b/;

/** True when a claude `user_said` text is machine-injected or protocol noise
 *  that must not become a narratable atom. Detects, by CONTENT:
 *    - hook feedback           — starts with "Stop hook feedback:"
 *    - user interrupts         — starts with "[Request interrupted by user" (incl. "… for tool use]")
 *    - continuation pastes     — starts with "This session is being continued from a previous conversation"
 *    - subagent protocol       — teammate body is shutdown_request/task_assignment/idle JSON
 *    - subagent spec briefs    — teammate body is a "You are IMPLEMENTER…/Your task is Task…" assignment
 *  KEEPS substantive teammate prose reports — those are reattributed (see
 *  parseTeammateMessage), not dropped. */
export function isMachineNoise(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith("Stop hook feedback:")) return true;
  // Hook ACTIVATION echo — Claude Code injects "A session-scoped Stop hook is
  // now active with condition: …" as a fake user turn when a session hook is
  // armed. Machine wrapping, not the journal-keeper's speech (observed: 26
  // atoms narrated "Ethan activated a session-scoped Stop hook…", 2026-06-10).
  if (trimmed.startsWith("A session-scoped Stop hook is now active")) return true;
  // Prefix, not equality — the interrupt comes in variants ("[Request interrupted
  // by user]", "[Request interrupted by user for tool use]").
  if (trimmed.startsWith("[Request interrupted by user")) return true;
  // Claude Code session-resume injects the prior conversation's summary as a fake
  // user turn; it's machine-injected recap, not the journal-keeper's authored
  // speech — drop it (else it narrates as "Ethan wrote a handoff", wrong-actor).
  if (trimmed.startsWith("This session is being continued from a previous conversation")) return true;
  const tm = parseTeammateMessage(text);
  if (tm) {
    if (PROTOCOL_TYPE_RE.test(tm.body)) return true;
    if (SPEC_BRIEF_RE.test(tm.body)) return true;
  }
  return false;
}
