import { buildGrainPrompt } from "./base-prompt";

// The prompt for a cluster at any depth. Its children are atoms or smaller clusters; both are
// already summarized, so the task is the same: group the items that belong together and keep the
// names, numbers and paths.
//
// The model returns {"threads":["<one sentence per thread.>", …],"cite"}. The structure is in the
// JSON shape because the model follows a format much more reliably than a style rule such as
// "periods, not semicolons". The prompt gives no number of threads: one and twelve are both
// normal. validateSchema joins the threads into the summary, so later code sees one string.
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
