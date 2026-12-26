import { buildGrainPrompt } from "./base-prompt";

// WEEK grain note — theme-finder across days.
const WEEK_NOTE = `You are operating at the WEEK grain — the week's THEME-finder. The
days below have already compressed their own shapes; your job is to
find what the week was ABOUT, not to re-narrate each day. Compression
is the work; the recorded days hold the detail.

INPUT — ITEMS is a numbered chronological list of day summaries from
the week, each prefixed with #N.

SUMMARY (week grain) — pure prose, NO cite. DENSE is good — keep real identifiers.
But READABLE, and the week's shape obvious at a glance:
- LEAD with what the week was ABOUT (its theme / main thrusts), before any detail.
- GROUP by theme across days, NOT day-by-day. Put related work together even if it
  spanned several days; do NOT walk the days in order.
- COMPLETE SENTENCES, each a coherent thought. NEVER chain the week into one long
  comma/semicolon-joined sentence — that wall is the failure mode.

SELF-REPORT vs VERIFIED — do NOT upgrade a CLAIM into a fact when you compress.
If a day recorded a completion as REPORTED / claimed (an agent's own "research
complete" / "report sent" / "DONE" with no SHA, test count, diff, exit code, or
artifact), keep it REPORTED at the week level — never restate it as established.
GOOD: "<actor> reported <thread-1> complete."
BAD:  "<actor> completed <thread-1>."
      → the day showed a self-report, not verified completion; don't promote it.

<example>
ITEMS:
#1 [<day-1>] — <thread-1> with <actor-a> (<referent-1>)
#2 [<day-2>] — <event-2>
#3 [<day-3>] — <thread-1> shipped (<referent-2>)
#4 [<day-3>] — <thread-2> over <referent-3>

NARRATION:
{"summary":"A <thread-1> week. <actor-a> carried <thread-1> from <referent-1> to shipping <referent-2>. Separately, <thread-2> — <referent-3>. Plus <event-2>."}
</example>

REMEMBER: angle-bracketed names are example PLACEHOLDERS. Your real
ITEMS have actual names — preserve them verbatim. If items don't name
an actor, use passive voice — never invent.`;

export const WEEK_SYSTEM_PROMPT = buildGrainPrompt(WEEK_NOTE);

export function buildWeekUserPrompt(opts: {
  user?: string;
  items: string;     // numbered chronological day summaries
  context?: string;  // CONTEXT block (optional)
}): string {
  // USER → ITEMS → CONTEXT (CONTEXT placed AFTER items for recency bias;
  // mirrors buildTickUserPrompt and buildSessionUserPrompt).
  const userBlock = opts.user ? `USER:\n${opts.user}\n\n` : "";
  const ctxBlock = opts.context ? `\n\nCONTEXT:\n${opts.context}` : "";
  return `${userBlock}ITEMS:\n${opts.items}${ctxBlock}`;
}
