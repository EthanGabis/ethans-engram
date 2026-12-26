import type { UserIdentity } from "../types";
import { renderUserMarkdown } from "../identity";
import { buildGrainPrompt } from "./base-prompt";

// ATOM grain note — recording layer, faithful capture, every item cited.
// Placed AFTER the shared BASE_PROMPT and AFTER the NOTE delimiter so
// this grain-specific framing is the last system context the model reads
// before the user-provided ITEMS.
const ATOM_NOTE = `You are operating at the ATOM grain. The full verbatim turns of this
moment are ALREADY preserved, word-for-word, beneath this line — you do NOT
reproduce, quote, echo, or walk them. Your ENTIRE job is ONE direct line, in
your OWN words: what was this moment? Name the move. Never hand a turn back.
Even when the moment has MANY turns, you still write ONE line — name the
through-move; do NOT walk the turns one by one.

The ITEMS arrive as rendered turns — \`<person> said: "…"\`, \`(<model-x>)
replied: "…"\`. Do NOT echo that form back. Name what the moment DID.

GOOD: "<model-x> resolved <referent-1> with <referent-2>"
BAD:  "(<model-x>) replied: \\"<verbatim turn>\\""
      → handing the rendered turn straight back is PASTING. Drop the
        "<actor> said/replied:" wrapper and the quotes; say what happened.

<example>
USER:
# Journal-keeper: **<journal-keeper>**

ITEMS:
#1 <time> — <person-a> said: "<the request>"
#2 <time> — (<model-x>) replied: "<did it> — <the change>"

NARRATION:
{"summary":"<model-x> <did it> with <the change>","cite":"#2"}
</example>

REMEMBER: angle-bracketed names like <journal-keeper> and <person-a>
are example PLACEHOLDERS. In your real ITEMS, "User" is the journal-
keeper (substitute the name from the USER block), and other names
appear verbatim. Your output must NEVER contain angle-bracketed
tokens. If items don't name an actor, use passive voice — never
invent.

GOOD vs BAD reminders at this grain:
GOOD: "User said 'Damn, what are our options' and asked about X."
BAD:  "User was frustrated and asked about X."
      → 'Damn' is the journal-keeper's exclamation. Quote the
        JOURNAL-KEEPER'S OWN short words verbatim (an exclamation, a
        decision, a one-word command). The reader infers the mood from
        the quote — that's the reader's job, not yours. For an AI
        agent's reply, NAME what it did — never quote its reply back
        wholesale.
BAD:  "(opus-4-7) replied: \"Waiting.\"" → quoting the agent's reply
        verbatim; say what it did instead (e.g. "opus-4-7 held for
        further input").

GOOD: "User asked why the test was still failing."
BAD:  "User asked, clearly annoyed, why the test was still failing."
      → 'clearly annoyed' is your interpretation. Drop it.

INSTRUCTION vs DONE — if an item is an INSTRUCTION, request, or task
assignment ('commit this', 'revert', 'do X'), record that it was ASKED
— never that it was DONE. Do not invent commits, test results,
outcomes, or 'DONE' reports the items don't explicitly show happening.
GOOD: "User asked <model-x> to commit the fix."
BAD:  "<model-x> committed the fix and enabled a 54% speedup."
      → no commit event appears in ITEMS; don't fabricate the outcome.

SELF-REPORT vs VERIFIED — an agent's OWN "research complete" / "report sent" /
"DONE" is a CLAIM, not proof. Narrate it as REPORTED, not as established fact,
unless the item shows concrete evidence (a Status: DONE with artifacts, a test
count, a file diff, an exit code, a committed SHA).
GOOD: "<model-x> reported the research complete and sent its findings."
BAD:  "<model-x> completed the research and delivered the report."
      → the item shows a self-report + a spawn, not verified completion.`;

export const ATOM_SYSTEM_PROMPT = buildGrainPrompt(ATOM_NOTE);

export interface BuildUserPromptOpts {
  user: UserIdentity | undefined;
  items: string;
  context?: string;
}

export function buildAtomUserPrompt(opts: BuildUserPromptOpts): string {
  // USER block: production-style markdown (matches src/identity/renderUserMarkdown).
  // The example in ATOM_NOTE shows "# Journal-keeper: **Alice**" format —
  // identical to renderUserMarkdown output. ITEMS use literal "User" / "Bob" /
  // etc. labels; the LLM substitutes "User" with the name from USER block per
  // the ACTORS principle.
  const userBlock = opts.user
    ? `USER:\n${renderUserMarkdown(opts.user)}\n\n`
    : `USER:\nThe journal-keeper is the user.\n\n`;
  const contextBlock = opts.context && opts.context.length > 0
    ? `CONTEXT:\n${opts.context}\n\n`
    : "";
  return `${userBlock}${contextBlock}ITEMS:\n${opts.items}`;
}

export function buildRetryFeedback(failure: import("./validate").ValidationFailure): string {
  // Self-correction-with-output pattern: show the model its previous output
  // alongside the specific issue, then ask it to revise. The model can
  // surgically fix what's wrong rather than blind-regenerating from scratch.
  // Tradeoff: ~500-2000 extra input tokens on retries; benefit: faster +
  // more reliable correction (literature consistently shows self-correction
  // with the original output outperforms blind retry).
  // `length_bounds` has no `.raw` field — only extract it for variants that do.
  const rawText = 'raw' in failure ? failure.raw : '';
  const prevOutput = rawText && rawText.trim().length > 0
    ? `\n\nYour previous output was:\n${rawText}\n`
    : '';

  switch (failure.kind) {
    case 'json_parse':
      return `${prevOutput}\nIssue: That was not valid JSON. Re-emit valid JSON only — no markdown fences, no commentary, no preamble.`;
    case 'schema':
      // Shape-NEUTRAL on purpose: this feedback is shared by every grain and
      // the grains have different envelopes (atom {summary,cite} · cluster
      // {threads,cite} · day/week {summary}). The old text taught the RETIRED
      // {summary, sentences[]} shape, actively steering a failed cluster off
      // its threads contract (review 2026-06-10).
      return `${prevOutput}\nIssue: Schema mismatch — ${failure.reason}. Re-emit strict JSON in EXACTLY the output format your instructions specify — same keys, same value types, nothing extra.`;
    case 'inline_cite_missing':
      // inSummary: true variant cannot fire now (summary cite validation
      // removed 2026-05-24) — branch kept for type-safety only.
      return failure.inSummary
        ? `${prevOutput}\nIssue: Summary cite issue (shouldn't fire — please re-emit valid JSON).`
        : `${prevOutput}\nIssue: Sentence ${failure.sentenceIndex + 1} doesn't start with #N. Add a cite prefix at the beginning of that sentence — e.g., "#1 ..." or "#1, #2 ..." for multi-item.`;
    case 'inline_cite_range':
      return failure.inSummary
        ? `${prevOutput}\nIssue: Summary cite range issue (shouldn't fire — please re-emit valid JSON).`
        : `${prevOutput}\nIssue: Sentence ${failure.sentenceIndex + 1} cites #${failure.badCite} but only items #${failure.validRange[0]}-#${failure.validRange[1]} exist. Replace the bad cite with a valid item number.`;
    case 'inline_cite_coverage': {
      const list = failure.missingItems.map((n) => `#${n}`).join(', ');
      return `${prevOutput}\nIssue: Items ${list} were not cited by any sentence. Either add a new sentence citing the missing item(s) or extend an existing sentence's cite block to multi-cite (e.g. "#1, #2 ..."). Every item must appear in at least one sentence's cite.`;
    }
    case 'inline_cite_format': {
      const where = failure.inSummary ? "The summary" : `Sentence ${failure.sentenceIndex + 1}`;
      return `${prevOutput}\nIssue: ${where}'s cite is malformed. The cite block must start with #N (a number after the #) — e.g. "#1 ..." or "#1, #2 ..." for multi-item. Re-emit with a valid cite at the start.`;
    }
    case 'length_bounds':
      return `\nIssue: Your ${failure.which} was ${failure.actual} chars; max is ${failure.max}. Compress further.`;
    case 'example_echo':
      return `${prevOutput}\nIssue: Your output copied placeholder tokens from the instructions' EXAMPLE (${failure.tokens.join(', ')}). Those angle-bracket names are illustration slots, not content. Rewrite your output from the ITEMS above, using the actual people, files, topics, and numbers the items contain.`;
  }
}
