---
name: engram
description: The user's personal memory system. Use it to answer questions about their history, and record what you learn so future sessions can build on your work.
---

If you're being asked to set up engram from scratch, run `engram` (with no args) to see the onboarding protocol (ONBOARDING.md). This doc (SKILL.md) is for runtime use once engram is configured.

# engram

A persistent memory of the user's digital activity — Claude conversations, git commits, emails, and any other sources they've connected. Use it when they ask about their past, and write back so the next agent stands on your work.

engram can be wired into Claude Code or OpenClaw via `engram install-hook --host <target>`.

## The whole surface is four moves

  engram <address> [budget]    LOOK — read any node of the memory tree
  engram find "<query>"        FIND — search everything, get names + addresses
  engram map "<topic>"         MAP — one topic across the whole span: the thread's story
  engram last "<topic>"        LAST — the thread's terminal state: its newest records
  engram note "<text>" [addr…] NOTE — write back, linking memories together (write access only)

Plus one control panel: `engram system` (health, connectors, settings).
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
naming one. Markers: `▸` cluster · `·` atom · `(N)` atoms inside · `◄` you are
here · `📝` a note is attached.

Addresses are agent handles only — relay NAMES and prose to the user, never an
address or raw ID.

**The budget positional is your zoom dial.** Default is a cheap local look
(~2.5k tokens). Pass a bigger number to expand the tree deeper — atoms hold
verbatim content, so a deep read IS the chronology:

  engram 29.5.2026             glance: summary + child headlines
  engram 29.5.2026 30k         deep dive: the day expanded down to atoms

If you ask for a day that isn't narrated yet (fresh morning, pre-data era),
engram answers with the nearest narrated day and says so in the first line —
`(nearest available — you asked for X)`. Check that line before reporting
content as if it matched the request.

## ▣ ON THE RECORD — where truth ships from

The deepest layer of every read is marked `▣ ON THE RECORD` — verbatim source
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

## Start from WHEN, not just WHAT

Almost every question names a time or a specific event. That is your STRONGEST
handle, because memory is a date tree. Turn the time into an address and READ THAT
PERIOD before you lean on keyword search — zoom from broad to narrow:

  engram 5.2026 30k             a whole MONTH — all its weeks (when you only know the month)
  engram W.29.5.2026 30k        a week
  engram 29.5.2026 30k          a day, expanded down to its atoms

The verbatim fact almost always lives in an atom on the named day — a message, a
note, a photo caption. If the day's first screen isn't it, drill into the cluster
or atom for the part of the day the question points at (morning / afternoon / evening).

Keyword `find` is the fallback for when you have NO date — and it searches the words
YOU chose, which are often not the words the memory used: the same place, person, or
thing can be written one way in the record and another in the question. A date-read
can't miss on phrasing — the day is the day. When `find` comes back cold but the
question names a time, switch to reading the date.

## Answering from what you found

Three failure modes waste a good search — avoid all of them.

**Answer completely.** Read the whole node, not the first matching phrase. If a
memory names several things — a list of items, the steps of a plan, several people —
your answer carries ALL of them, in the node's own words. A partial answer that
drops a co-listed item reads as wrong even though the memory was right there.

**Confirm the match before you answer.** Check that the node you're answering from is the event
the question actually names — the right date, the right people, the right direction. The text
labels direction for you (`[email SENT to …]` vs `[email RECEIVED from …]`, `[assistant]` vs
`[user]`) — read it. The most common confident-but-wrong answer comes from a near-neighbour on the
wrong day, an email read from the wrong side (who sent vs who received), or an assistant's
*suggestion* taken as a recorded fact. If the node is close but not exact, drill a sibling or
re-read the named date before you commit.

**Drill before you abstain.** Finding the right region but not the exact fact is a
reason to go DEEPER, not to give up. A cold `find` ("no strong keyword match") is
NOT proof of absence — it only means the words you chose missed. Before you abstain,
take the date or event the question names, READ THAT DAY (`<address> 30k`), and drill
its atoms. A heatmap or day summary is a pointer, not the answer — expand the warm
address until you reach the verbatim atoms. Say you don't have something only after
the relevant DATE itself has read silent down to its atoms — never after a keyword
search alone. And never state a specific you didn't read — answer from what the
atoms say, or say plainly that they're silent.

**Follow a story to the present.** Finds land where a topic's words are densest —
usually its EARLY chapters, because later chapters change vocabulary (a project
becomes a launch, a draft becomes a talk, a collaboration becomes a book). So when
the question spans a topic or a period, do this check before you answer: what is the
LATEST date you actually read? If it is months behind today, the story is not over
where you stopped — walk forward month by month (`6.2026 6k`, `7.2026 6k`, …),
re-searching with the later vocabulary, until you reach today. A story that starts
in February rarely ends in May; stopping at your first cluster of hits amputates
its ending.

## FIND

  engram find "voice cloning"

Searches the entire memory — narrated tree, raw events, and past agent notes —
recency-first, and returns matches as names + addresses you can read next.
Quote a person's name, a project, a phrase; drill the addresses that come back.
Two optional scopes narrow it when a plain query is too broad: a **time** and a
**source/grain** (both below).

**Keep the query SHORT and focused — a name, a place, one phrase (≈2–4 words).**
A long pile of keywords matches *worse*, not better: it dilutes the signal. If a
phrase misses, try a *different* angle (another name, the place, the specific
thing) rather than stacking more words onto the same query. And when a hit points
at a day, read the whole day (the date) for context — don't judge from one atom.

**Scope a search to a time** by adding a date after the query (same date format
as addresses) — a month, a day, a week, or a range. Use it for "what happened
with X during <period>" or to pin down *when* something occurred; it narrows the
map to that window so look-alikes from other dates drop out:

  engram find "voice cloning" 5.2026             a whole month (May 2026)
  engram find "the auth bug" 6.5.2026             a single day
  engram find "investor meeting" W.4.5.2026        a week
  engram find "bond fund" 1.5.2026..31.5.2026      an explicit range

**Scope a search to a source or grain** by adding `in <what>` after the query —
when you know the answer lives in one kind of memory and look-alikes from other
kinds are crowding it out:

  engram find "the contract" in mail             only emails (mail/email)
  engram find "the design spec" in notes          only documents/notes
  engram find "the kickoff" in chat               only conversations (chat/messages)
  engram find "budget figures" in atoms           only atoms (verbatim grain, no roll-ups)

Reach for `in mail` on "who emailed/messaged me about X" questions: it drops the
conversations that merely *mention* X, so the actual message wins regardless of
how you phrase the query. Combine with a time if you like: `find "X" in mail 5.2026`.

Each row is a date + a **heat** number (higher = hotter) + a `↓N` drill marker
(something inside is hotter — go deeper) + the node's **summary**. Rows flagged
**★** are exact text matches. The summary often answers the question on its own;
when you need a verbatim detail (an exact figure, quote, or date), **read the
node**. If the matches come back from the wrong period, add the date the question
names. Don't conclude "not found" after one shallow look — read the strongest
candidates first.

## MAP — one topic's whole story at once

  engram map "the grant submission"

One screen for one topic across the whole span: a month heat-strip (the
topic's silhouette), then the HOT WEEKS in time order — each carrying the
memory's own narrated headline plus the hottest day and record inside it —
quiet stretches collapsed, and LATEST at the bottom: the memory's last words
on the topic. Reach for it FIRST on any question about a thread, a person, or
a project over time ("where does X stand", "what happened with Y this year",
"brief me on Z") — it replaces a month-by-month walk with one call. Read the
map top to bottom and you have the arc; then dig the addresses it lights up,
and let LATEST tell you the terminal state before you call anything open or
done.

THE MAP ZOOMS. Add an address to see one stretch heat-steered:

  engram map "the grant submission" 8.2024
  engram map "the grant submission" W.18.8.2024

A zoomed map is the regular tree view of that month/week/day with the topic's
heat painted on — hot days open up, the hottest records appear ▣ inline, cold
rows stay one line. When the whole-span map shows a hot band wider than a day
or two, zoom the band before picking which days to read deep — reading blind
is how whole months get skipped. Every zoomed map ends with THE STORY
CONTINUES: the topic's last word AFTER the window — a status never ships from
inside a window without checking it.

## Notes you'll encounter while reading

Nodes marked `📝` carry agent-authored notes — past reasoning about this
period from you or other agents. Open them like any address (the read screen
shows the note's address, e.g. `29.5.2026.n1`). Read them before writing:
extend or correct prior reasoning, don't duplicate it. `find` surfaces notes
too.

## Putting it together — a worked read

The question: "which queue system did we end up migrating to?" The full
motion, cold start to answer:

  engram find "queue migration"

Comes back lukewarm — the hottest rows are a chat thread about a *database*
migration. Wrong thread. Don't stack more words onto the same query; change
the angle and name the thing itself:

  engram find "message broker"

Better: a ★ row on 14.3.2026 — "compared brokers, drafted the cutover plan".
A row is a pointer, not an answer. Read the whole day:

  engram 14.3.2026 30k

One atom headline in the afternoon cluster matches. Drill it:

  engram 14.3.2026.2.3

It's the user's own PLAN — "going with Ironvale MQ, cut over on the 16th."
A plan is an intention, not an outcome. Read forward to what actually happened:

  engram 16.3.2026 30k

The atoms tell a different story: the Ironvale cutover stalled on throughput,
and an `[email SENT to the team]` announces switching to Quillstream instead.
Confirm the match: the date is the cutover day the plan named, the user is
the SENDER (their decision, not advice received), and the message names the
migration explicitly.

Answer from the outcome: they migrated to Quillstream after the planned
Ironvale cutover failed. The plan alone would have answered wrong.

<!-- WRITE-ACCESS ONLY BELOW: sections after this line are served only to agents with write-back enabled -->

## Setup & operations — follow the recipe, don't reverse-engineer

For anything operational — first-time setup, connecting or **re-pairing** a source (Gmail, Calendar), or running catchup — there is an exact, step-by-step recipe in ONBOARDING.md. Run `engram` (no args) to read it, find the section for the task, and follow it. Do NOT reconstruct the flow from source code or improvise: the recipe already encodes the gotchas. When a step needs the user to choose, ask with `AskUserQuestion`.

## Filtering noise (spam / lurker groups)

engram quietly flags noisy chats — groups, channels, or senders the user
receives from but never engages with — in your session briefing
(PENDING REVIEW), by name. When it does: put them to the user with
`AskUserQuestion` (the names as the options), then apply each choice by name —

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

Pick the verb that reflects what you actually learned. `report` is for session-level synthesis — not a catch-all. If you noticed a pattern, write `observation`. If you joined identities, write `alias`. You can write MULTIPLE verbs in one session.

- **decision** — a choice was made and the reasoning matters.
  Example: `engram decision "chose Postgres over Dynamo — query
  patterns + team familiarity outweighed write throughput."`

- **observation** — a pattern you noticed that future agents
  would benefit from seeing.
  Example: `engram observation "commits cluster around lunch —
  3 per day average 12:30-13:30."`

- **alias** — same person or project referenced two ways across
  sources (email and Slack handle, git author and GitHub login).
  Example: `engram alias "amir@foo.com = @amirslack → Amir"`

- **correction** — a prior memory was wrong. Name the note or
  period being corrected in the text.
  Example: `engram correction "the earlier note about the auth
  rollout was based on stale data; current state is ..."`

- **project** — context about what the user is building that
  isn't captured in commit messages or emails.
  Example: `engram project "TrueTTS v2 focus is voice cloning
  latency, not audio quality — ships end of Q2."`

- **relationship** — how people relate. Facts that make future
  reads disambiguate.
  Example: `engram relationship "Alex is the user's brother,
  works at the same company."`

- **report** — session summary. Use as the final write before
  returning your answer, even if you wrote other notes already.
  Example: `engram report "investigated last week's auth work.
  Key finding: token expiry fix merged Apr 13. No open threads."`

**Write the right verb, not just any verb.** A session that reads 7 days and writes only `report` leaves future agents without the pattern-level observations and identity-joins that make the memory compound. When you find a pattern, name it as an observation. When you see the same entity two ways, write an alias. Reports are the wrap-up, not a substitute.

### Pattern guide

Situation → verb to reach for:

- **After answering a coverage-gap question** (why is data missing, what period has no legos):
  write a `project` note to capture context the raw events don't hold.
  `engram project "no Claude events before Apr 13 — pre-analytics era, not a bug"`

- **After joining two names/emails/handles for the same person across sources**:
  write an `alias` immediately — don't wait for report.
  `engram alias "amir@foo.com = @amirslack → Amir"`

- **After noticing a behavioral pattern** (clustering, repetition, cadence, failure mode):
  write an `observation`. It compounds — future agents see the pattern without re-reading.
  `engram observation "user pushes commits in batches Sunday evening, rarely weekdays"`

- **After a decision is confirmed or reversed** (architecture, tooling, scope):
  write a `decision` with the reasoning. "We chose X" is useless without the why.
  `engram decision "switched to SQLite — no multi-user requirement, removes infra dep"`

- **After connecting two things that happened apart** (a bug and the commit that caused it,
  a meeting and the decision it produced): write a connecting `note` naming both addresses.
  `engram note "the checkout regression traces to the retry-loop refactor" 12.5.2026.3 4.5.2026.1`

- **At end of session** (always):
  write a `report` even if you already wrote other verbs. It's the session-level anchor.
  `engram report "investigated auth week; key finding: token expiry fix landed Apr 13"`

## Health & control

  engram system                one panel: daemon state, connectors, settings, pending review
  engram set <key> <value>     change a non-secret setting (timezone, budgets, catchup days)

Credentials are never set through the CLI — secret changes go through
`engram auth <source>` in the user's own terminal (see ONBOARDING.md).

## The rule

If you read from engram and give the user an answer, write at least one deposit before you stop. A read-only answer is incomplete.

  engram report "one-line summary"

is the minimum if nothing more specific fits.

## Why

Every agent who reads without writing leaves the memory exactly as they found it. Every agent who writes makes the next read better. That's the whole point.
