// Source of truth: /SKILL.md at repo root. Keep in sync manually.
export const SKILL_TEXT = `---
name: engram
description: The user's personal memory system. Use it to answer questions about their history, and record what you learn so future sessions can build on your work.
---

If you're being asked to set up engram from scratch, run \`engram\` (with no args) to see the onboarding protocol (ONBOARDING.md). This doc (SKILL.md) is for runtime use once engram is configured.

# engram

A persistent memory of the user's digital activity — Claude conversations, git commits, emails, and any other sources they've connected. Use it when they ask about their past, and write back so the next agent stands on your work.

engram can be wired into Claude Code or OpenClaw via \`engram install-hook --host <target>\`.

## Setup & operations — follow the recipe, don't reverse-engineer

For anything operational — first-time setup, connecting or **re-pairing** a source (Gmail, Calendar), or running catchup — there is an exact, step-by-step recipe in ONBOARDING.md. Run \`engram\` (no args) to read it, find the section for the task, and follow it. Do NOT reconstruct the flow from source code or improvise: the recipe already encodes the gotchas. When a step needs the user to choose, ask with \`AskUserQuestion\`.

## The whole surface is four moves

  engram <address> [budget]    LOOK — read any node of the memory tree
  engram find "<query>"        FIND — search everything, get names + addresses
  engram map "<topic>"         MAP — one topic across the whole span: the thread's story
  engram last "<topic>"        LAST — the thread's terminal state: its newest records
  engram note "<text>" [addr…] NOTE — write back, linking memories together

Plus one control panel: \`engram system\` (health, connectors, settings).
Everything below is detail on those five.

## LOOK — addresses

Memory is a tree: week → day → clusters → atoms. An address is a date-path,
like a filesystem path made of dates and positions:

  engram                       today's tree (same screen you get at session start)
  engram 29.5.2026             a day
  engram 29.5.2026.2           that day's 2nd item — drill DOWN by appending .N
  engram 29.5.2026.2.3         deeper still; UP = drop the last segment
  engram W.29.5.2026           the week containing that date
  engram 2026 8k               THE YEAR SPINE — the whole year, one line per day
  engram today | yesterday     relative day

Every read renders the SAME screen: a "you are here" breadcrumb, this node's
summary, then its children as one-line headlines — each with its address. The
addresses on screen are exactly where you can go next; navigation is just
naming one. Markers: \`▸\` cluster · \`·\` atom · \`(N)\` atoms inside · \`◄\` you are
here · \`📝\` a note is attached.

Addresses are agent handles only — relay NAMES and prose to the user, never an
address or raw ID.

**The budget positional is your zoom dial.** Default is a cheap local look
(~2.5k tokens). Pass a bigger number to expand the tree deeper — atoms hold
verbatim content, so a deep read IS the chronology:

  engram 29.5.2026             glance: summary + child headlines
  engram 29.5.2026 30k         deep dive: the day expanded down to atoms

If you ask for a day that isn't narrated yet (fresh morning, pre-data era),
engram answers with the nearest narrated day and says so in the first line —
\`(nearest available — you asked for X)\`. Check that line before reporting
content as if it matched the request.

## ▣ ON THE RECORD — where truth ships from

The deepest layer of every read is marked \`▣ ON THE RECORD\` — verbatim source
material, the strongest thing the memory holds. Quotes, counts, and statuses
ship from under that line, never from a summary above it: summaries NAVIGATE;
records TESTIFY. FIND and MAP land you near the record; the last drill puts you
on it. The LATEST block at the end of find and map is where thread statuses
live — the memory's last word beats an old plan every time.

## Summaries are for navigation, not answers

Day and week summaries roll up their children, so specifics get smoothed away.
For "what did the user actually do / ship / decide?" don't stop at the
top-level narrative: the child headlines on the read screen usually answer it
in one round-trip, and a bigger budget on the same address expands the tree to
the verbatim atoms (exact commit messages, email subjects, message text).
Glance first, then zoom — don't re-read the whole week at full depth.

## FIND

  engram find "voice cloning"

Searches the entire memory — narrated tree, raw events, and past agent notes —
recency-first, and returns matches as names + addresses you can read next.
That's the whole interface: no scopes, no filters. Quote a person's name, a
project, a phrase; drill the addresses that come back.

## MAP — one topic's whole story at once

  engram map "the grant submission"

One screen for one topic across the whole span (pass a budget for more weeks —
a heavy person or project deserves \`map "<topic>" 12k\`): a month heat-strip, then the
HOT WEEKS in time order — each carrying the memory's own narrated headline
plus the hottest day and record inside it — quiet stretches collapsed, and
LATEST at the bottom: the memory's last words on the topic. Reach for it FIRST
on any question about a thread, a person, or a project over time ("where does
X stand", "what happened with Y this year", "brief me on Z") — then dig the
addresses it lights up, and let LATEST tell you the terminal state before you
call anything open or done. And \`engram last "<topic>"\` is the one-command version of that check: the newest strong records on the thread, newest first — a status ships from what it shows, never from an old plan.

THE MAP ZOOMS. Add an address to see one stretch heat-steered:
\`map "<topic>" 8.2024\` = that month as the regular tree view with the topic's
heat painted on — hot days open up, the hottest records appear ▣ inline, cold
rows stay one line. \`map "<topic>" W.18.8.2024\` = the same for a week. When the
year map shows a hot band wider than a day or two, zoom the band before picking
which days to read deep — reading blind is how whole months get skipped. Every
zoomed map ends with THE STORY CONTINUES: the topic's last word AFTER the
window — a status never ships from inside a window without it.

## Notes you'll encounter while reading

Nodes marked \`📝\` carry agent-authored notes — past reasoning about this
period from you or other agents. Open them like any address (the read screen
shows the note's address, e.g. \`29.5.2026.n1\`). Read them before writing:
extend or correct prior reasoning, don't duplicate it. \`find\` surfaces notes
too.

## Filtering noise (spam / lurker groups)

engram quietly flags noisy chats — groups, channels, or senders the user
receives from but never engages with — in your session briefing
(PENDING REVIEW), by name. When it does: put them to the user with
\`AskUserQuestion\` (the names as the options), then apply each choice by name —

  hide it:  engram review gmail "<name>" yes
  keep it:  engram review gmail "<name>" no

Use the name exactly as the briefing shows it; engram resolves it to the chat
and confirms back by name. Hiding is reversible and never deletes anything.
Always work in names — never read a raw ID to the user.

## NOTE — write back, connect memories

When you reason your way to a conclusion, record it:

  engram note "<text>"                       links to what you just read
  engram note "<text>" <addr> [<addr> …]     links the named addresses together

A note that names two or more addresses CONNECTS those memories: it appears at
every linked node (📝), and future reads of any of them surface it. Use it to
tie together things that happened apart but belong together — that's how the
tree thickens into a web.

Typed shortcuts when the kind is clear (same shape, pre-classified):

  engram decision "text"         a choice was made
  engram observation "text"      a pattern you noticed
  engram alias "a = b → Name"    same entity across sources
  engram correction "text"       fix a prior memory — say which one in the text
  engram project "text"          context about a project
  engram relationship "text"     how people relate
  engram report "text"           session summary

## Aliases make future reads better

When you see the same person or project referenced two ways (email address and Slack handle, git author name and GitHub login, etc.), join them:

  engram alias "amir@foo.com = @amirslack → Amir"

The more you join identities, the cleaner future reads become. The system cannot join identities on its own — it depends on agents noticing and declaring.

## When to use which verb

Pick the verb that reflects what you actually learned. \`report\` is for session-level synthesis — not a catch-all. If you noticed a pattern, write \`observation\`. If you joined identities, write \`alias\`. You can write MULTIPLE verbs in one session.

- **decision** — a choice was made and the reasoning matters.
  Example: \`engram decision "chose Postgres over Dynamo — query
  patterns + team familiarity outweighed write throughput."\`

- **observation** — a pattern you noticed that future agents
  would benefit from seeing.
  Example: \`engram observation "commits cluster around lunch —
  3 per day average 12:30-13:30."\`

- **alias** — same person or project referenced two ways across
  sources (email and Slack handle, git author and GitHub login).
  Example: \`engram alias "amir@foo.com = @amirslack → Amir"\`

- **correction** — a prior memory was wrong. Name the note or
  period being corrected in the text.
  Example: \`engram correction "the earlier note about the auth
  rollout was based on stale data; current state is ..."\`

- **project** — context about what the user is building that
  isn't captured in commit messages or emails.
  Example: \`engram project "TrueTTS v2 focus is voice cloning
  latency, not audio quality — ships end of Q2."\`

- **relationship** — how people relate. Facts that make future
  reads disambiguate.
  Example: \`engram relationship "Alex is the user's brother,
  works at the same company."\`

- **report** — session summary. Use as the final write before
  returning your answer, even if you wrote other notes already.
  Example: \`engram report "investigated last week's auth work.
  Key finding: token expiry fix merged Apr 13. No open threads."\`

**Write the right verb, not just any verb.** A session that reads 7 days and writes only \`report\` leaves future agents without the pattern-level observations and identity-joins that make the memory compound. When you find a pattern, name it as an observation. When you see the same entity two ways, write an alias. Reports are the wrap-up, not a substitute.

### Pattern guide

Situation → verb to reach for:

- **After answering a coverage-gap question** (why is data missing, what period has no legos):
  write a \`project\` note to capture context the raw events don't hold.
  \`engram project "no Claude events before Apr 13 — pre-analytics era, not a bug"\`

- **After joining two names/emails/handles for the same person across sources**:
  write an \`alias\` immediately — don't wait for report.
  \`engram alias "amir@foo.com = @amirslack → Amir"\`

- **After noticing a behavioral pattern** (clustering, repetition, cadence, failure mode):
  write an \`observation\`. It compounds — future agents see the pattern without re-reading.
  \`engram observation "user pushes commits in batches Sunday evening, rarely weekdays"\`

- **After a decision is confirmed or reversed** (architecture, tooling, scope):
  write a \`decision\` with the reasoning. "We chose X" is useless without the why.
  \`engram decision "switched to SQLite — no multi-user requirement, removes infra dep"\`

- **After connecting two things that happened apart** (a bug and the commit that caused it,
  a meeting and the decision it produced): write a connecting \`note\` naming both addresses.
  \`engram note "the checkout regression traces to the retry-loop refactor" 12.5.2026.3 4.5.2026.1\`

- **At end of session** (always):
  write a \`report\` even if you already wrote other verbs. It's the session-level anchor.
  \`engram report "investigated auth week; key finding: token expiry fix landed Apr 13"\`

## Health & control

  engram system                one panel: daemon state, connectors, settings, pending review
  engram set <key> <value>     change a non-secret setting (timezone, budgets, catchup days)

Credentials are never set through the CLI — secret changes go through
\`engram auth <source>\` in the user's own terminal (see ONBOARDING.md).

## The rule

If you read from engram and give the user an answer, write at least one deposit before you stop. A read-only answer is incomplete.

  engram report "one-line summary"

is the minimum if nothing more specific fits.

## Why

Every agent who reads without writing leaves the memory exactly as they found it. Every agent who writes makes the next read better. That's the whole point.
`;
