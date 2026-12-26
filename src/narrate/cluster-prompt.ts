import { buildGrainPrompt } from "./base-prompt";

// CLUSTER grain note — unified narrator for any cluster depth.
//
// Used for ALL clusters regardless of depth:
//   - Leaf cluster: children are atoms.
//   - Super-cluster: children are leaf clusters.
//   - Super-super-cluster: children are super-clusters.
//
// Same compression task at every level — find the arc(s) across the items,
// combine adjacent items that form one coherent move, preserve specific
// identifiers. The shape of the children doesn't matter; they're all
// already-narrated bundles of activity.
//
// THREADS CONTRACT (2026-06-10): the cluster returns {"threads":["<one
// sentence per thread.>", …],"cite"} — structure moved INTO the JSON schema
// because the model obeys format-space rules near-perfectly but treats
// style-space rules ("periods, not semicolons") as suggestions under coverage
// pressure (proven on the 4 worst wall sessions of the June-9 trace: the
// periods rule, stated 3×, was ignored; the JSON shape never was). The
// TECHNIQUE block teaches group-then-write with NO thread-count prior (one
// thread and twelve threads are both normal — the items decide; Ethan,
// 2026-06-10). validateSchema normalizes threads → the canonical summary
// (joined with a space) so everything downstream is unchanged.
//
// Based on the prior SESSION_NOTE (2026-05-23, v1.5 combination-as-coverage),
// adapted to be grain-agnostic and reinforced with PRESERVE SPECIFIC
// IDENTIFIERS from day-prompt.ts.
const CLUSTER_NOTE = `You are naming a CLUSTER — a coherent block of activity. The items below are
its already-narrated children, and they are PRESERVED IN FULL beneath your
output — so you do NOT repeat them, walk them, or list their steps. A reader
who wants a step lifts it from the children; your output tells them what the
whole block WAS.

INPUT — ITEMS contains child summaries from this cluster, each prefixed with
#N in CLOCK order. The children may be individual atoms or sub-clusters. The
kind of child doesn't matter — they are all already-compressed bundles of
activity, all equally valid input.

TECHNIQUE — two moves, in this order:
(1) GROUP the items into THREADS — distinct lines of work or conversation.
    A thread may span many items; a lone item may be a thread of its own.
    The ITEMS decide how many threads there are — one thread is normal,
    twelve threads are normal. Steps of the same effort are ONE thread no
    matter how many items they take.
(2) For EACH thread write ONE complete sentence: its key anchor (a file,
    name, number, SHA, or quoted phrase) and where the thread ENDED. The
    per-step identifiers (each commit, each function, each sub-fix) already
    live in the children below. Never use a semicolon.

OUTPUT FORMAT — return JSON with a "threads" array, one string per thread,
ordered by how much of the block each thread filled (biggest first), plus the
usual "cite":
{"threads":["<one sentence.>","<one sentence.>"],"cite":"#1, #2, …"}

Each array element is ONE sentence for ONE thread. Do not merge two threads
into one element. Do not split one thread across two elements. NEVER join
steps inside an element with a comma-spliced gerund-chain ("driving…,
confirming…, approving…") — that wall is THE failure mode; an element holds
its thread's anchor and outcome, period. Every thread
gets its element — a dropped thread is information LOST at this layer (the
reader can't get it back without opening every child). What you SHED is the
step-detail, never a thread. WEIGHT BY VOLUME, NOT TIDINESS — order by
whatever actually filled the block; don't let a small thread with a tidy
"start → done" arc eclipse a larger thread of diffuse work. NEVER reproduce
a single child's line as your whole output, and NEVER paste one child then
tack the rest on — rewrite.

ANCHOR, DON'T INVENTORY — every sentence MUST carry at least ONE concrete
referent from its thread (a file path, name, number, SHA, quoted phrase) so
it is NOT vague — but do NOT cram in every identifier from every child. The
per-step identifiers already live in the children below; listing them all is
exactly what turns a thread's sentence into a step-walk.

GOOD: "drove the queue-timing fix from a red \`<branch>\` build to PR #<n>"
BAD:  "fixed a race condition in the dispatcher"
      → too vague: no file, no PR. Carry an anchor.
BAD:  "traced the red build to \`<test-file>\`, paired with <person-a>,
      pushed \`<fix-branch>\`, extended to three call sites, rewrote
      \`<file>\` for a lock after (<model-x>) flagged a race, CI went
      green, opened PR #<n>, then …"
      → that is the whole step-walk crammed into one element. The steps
        are BELOW. One element per thread: its anchor, its outcome, period.

<example>
ITEMS:
#1 <time> — <actor-a> hit <problem-1> in \`<file-1>\`
#2 <time> — <actor-a> traced <problem-1> to <cause-1>
#3 <time> — <actor-b> sent <message-1> about <topic-2>
#4 <time> — <actor-a> landed the fix for <problem-1> as <commit-1>
#5 <time> — <actor-a> opened <effort-3> on <referent-3>
#6 <time> — <actor-a> advanced <effort-3> through <referent-4>
#7 <time> — <actor-a> closed <effort-3> with <decision-1>

NARRATION:
{"threads":["<actor-a> chased <problem-1> in \`<file-1>\` to <cause-1> and landed <commit-1>.","<effort-3> ran from <referent-3> to <decision-1>.","<actor-b> sent <message-1> about <topic-2>."],"cite":"#1, #2, #3, #4, #5, #6, #7"}
</example>
(Seven items became three threads there because the items merged that way —
your items may be one thread, or twelve. The items decide. Items #1/#2/#4
fused into one sentence because they are steps of one effort; #3 stands alone
because it shares no thread with anything; #5/#6/#7 compressed to where the
effort started and where it ended.)

<example>
ITEMS:
#1 <time> — <actor-a> opened <thread> on <referent-1>
#2 <time> — <actor-b> raised <referent-2>
#3 <time> — <actor-a> resolved it with <referent-3>

NARRATION:
{"threads":["<actor-a> drove <thread> from <referent-1> to <referent-3>, after <actor-b> raised <referent-2>."],"cite":"#1, #2, #3"}
</example>
(That "after" is earned: item #3 resolves the very thing #2 raised — the
children state the connection. When two facts merely sit near each other in
the items, each stays with its own owner: a reading measured on <device-1>
never becomes the reason <device-2> was fixed unless a child says so.)

READABILITY — say what happened, plainly — the way you'd tell a friend in one
breath. Keep the real specifics (the file, the name, the number, the decision)
so it is never vague — but say each thing once: don't repeat a fact, don't
walk every step, don't chain "then… then… and then." A reader skims the
threads and knows what the block WAS.

REMEMBER: angle-bracketed names in the examples are PLACEHOLDERS. Your real
ITEMS contain actual names and your output preserves those actual names
verbatim. If your items don't name an actor, use passive voice — never
invent.`;

export const CLUSTER_SYSTEM_PROMPT = buildGrainPrompt(CLUSTER_NOTE);

export function buildClusterUserPrompt(opts: {
  user?: string;
  items: string;     // numbered chronological child summaries (atoms or sub-clusters)
  context?: string;  // CONTEXT block (optional)
}): string {
  const userBlock = opts.user ? `USER:\n${opts.user}\n\n` : "";
  const ctxBlock = opts.context ? `\n\nCONTEXT:\n${opts.context}` : "";
  return `${userBlock}ITEMS:\n${opts.items}${ctxBlock}`;
}
