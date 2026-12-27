// Detection + parsing of claude message content that must NEVER be narrated:
// hook/system injections, user interrupts, and subagent protocol/spec traffic.
//
// Used in three places, so the rules cannot drift apart:
//   - src/events/predicates.ts: affectsNarration(), for events that are already stored
//   - src/connectors/claude/normalize.ts: at ingest
//   - src/narrate/atom-render.ts: to name the subagent
//
// It works by content, not by the transcript's `isMeta` flag, because that flag is not stored on
// the event.

// The wrapper around a message between subagents. Extra attributes (color=, summary=, ...) can
// follow teammate_id; without them in the pattern, a subagent's work would be credited to the user.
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
// Spec briefs: a task that tells a subagent what to do. The model narrated these instructions as
// finished work, so they are dropped. The markers are specific and case-sensitive, so a real
// report from a teammate stays.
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
  // Claude Code injects "A session-scoped Stop hook is now active with condition: ..." as a user
  // turn. The user did not write it.
  if (trimmed.startsWith("A session-scoped Stop hook is now active")) return true;
  // Prefix, not equality — the interrupt comes in variants ("[Request interrupted
  // by user]", "[Request interrupted by user for tool use]").
  if (trimmed.startsWith("[Request interrupted by user")) return true;
  // When a session resumes, Claude Code injects a summary of the earlier conversation as a user
  // turn. The user did not write it.
  if (trimmed.startsWith("This session is being continued from a previous conversation")) return true;
  const tm = parseTeammateMessage(text);
  if (tm) {
    if (PROTOCOL_TYPE_RE.test(tm.body)) return true;
    if (SPEC_BRIEF_RE.test(tm.body)) return true;
  }
  return false;
}
