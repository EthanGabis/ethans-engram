// AUTO-GENERATED from /ONBOARDING.md by scripts/sync-onboarding.ts — do not edit by hand.
// This is what `engram` (no args) serves to an agent. Regenerate it with: bun scripts/sync-onboarding.ts
export const ONBOARDING_TEXT = `# engram — INSTALL & ONBOARDING GUIDE FOR THE AI AGENT

**READ THIS FIRST.** You are an AI agent. A human asked you to set up **engram** for
them. This guide is self-contained — you are NOT expected to know anything about
engram in advance. Follow it top to bottom. *(If you're reading this because you ran
\`engram\` with no arguments, engram is already installed — skip to **Step 2**.)*

## Your role (the one rule that governs everything)

The human NEVER touches engram. They never run its commands, never read its output,
never see a config key, a coord, or a JSON blob. **You are their only interface
to it:**
- YOU run every command (install, connect, daemon, reads).
- YOU translate everything engram says into plain language for them.
- When you need a decision, ask with your native choice UI (e.g. \`AskUserQuestion\`),
  using human-meaningful **names** — never paste engram's raw output, IDs, or JSON at them.

Think of engram as a tool only you can see. The human just talks to you.

## What engram is (so you can explain it)

engram is a local-first persistent memory. It ingests the human's digital life —
AI-coding sessions, git, Gmail and Calendar — and a local AI
model narrates it into a navigable, date-addressed memory that briefs every future AI
session. Everything runs on THEIR machine. No cloud, no accounts, no API keys.

## Before you start — tell the human, get their OK

- **Requirements:** macOS; a capable machine (the narrator needs ~26GB of memory
  while it runs — a light laptop won't run it well); ~30GB free disk. If the machine can't
  meet this, stop and tell them.

---

## STEP 1 — INSTALL  *(skip this if \`engram\` already runs)*

Pull the two local models (about 26GB; this is the slow step), then run the installer from
inside this folder:

    ollama pull qwen3.6:35b-a3b-q4_K_M
    ollama pull qwen3-embedding:4b
    bash scripts/install.sh

What it does (relay the gist to the human):
- Installs **Bun** (the runtime) if missing.
- Checks that **Ollama** (the local AI server) and both models are present, and prints the
  exact command if something is missing.
- Installs the engram program and puts the **\`engram\`** command on PATH.
- Writes \`~/.engram/.env\` with the local Ollama address.

If \`engram\` isn't found afterward, open a new shell or run:
\`export PATH="$HOME/.engram/bin:$PATH"\`.

Verify the install:

    engram doctor --json

---

## STEP 2 — ONBOARD

### Absolute rules
- **Secrets never land in this chat.** Anything flagged as a secret handoff goes through
  \`engram auth <source>\` in the human's own terminal.
- **Never connect a source without asking first** — even if they say "do everything,"
  confirm the list.
- **Verify every connect with \`engram doctor\` before moving on.** Shell exit codes lie;
  parse the status.

### The flow

**1. Discover.** Run \`engram doctor --json\`. Skip sources already set up, and sources not
installed on the machine.

**2. Ask.** Show the human the remaining sources in plain English; wait for an explicit
answer. If they say "everything," flag that Gmail/Calendar need credentials they'll grab
themselves.

**3. Connect, one at a time.** Use the source table below. After each, re-run
\`engram doctor\` and confirm it's good before moving on. If a connect exits non-zero, read
the JSON and report the specific failing field in plain English.

**4. Decide how far back to ingest (catchup).** Ask how much history to pull. The first
poll backfills from N days ago; after that the daemon polls every 5 min for new data
only. Either run \`engram catchup\` (interactive — engram prompts with a recommended
default) or ask yourself ("How far back should engram pull? Recommended 30 days.") and
remember N (default 30).

**5. Show off.** Run \`engram snapshot\` and share it: *"This is what your future AI sessions
will see at startup."* It's sparse until the daemon polls — that's expected; richer later.

**6. Start the daemon (long-running).** \`engram daemon --catchup <N>\`. **This command does
not return** — it polls every 5 min and stays running. Tell them: *"First poll backfills
<N> days — a few minutes. The daemon then keeps running in this terminal; open a new tab
for anything else, or close this terminal to stop it."* Run it as the final step.

**7. Done.** Setup is one-time. Future engram use is \`engram skill\` (the runtime protocol)
plus the reads below — not this guide. From then on, engram flags noisy chats
(groups/channels/senders the human receives from but never engages with) in the session
briefing; present them by name with \`AskUserQuestion\` and hide the ones they don't want
(reversible).

### Source table

| Source | How to connect | Human action required |
|---|---|---|
| claude | \`engram connect claude\` | In Claude Code: \`/plugin marketplace add https://github.com/EthanGabis/ethans-engram.git\` then \`/plugin install engram@engram\`. Tell you when done. |
| codex (reads memory only; its sessions are not imported) | \`engram connect codex\` | In Codex: same marketplace add, then \`/plugin install engram@engram\`. Tell you when done. |
| openclaw | \`engram connect openclaw\` | Restart the OpenClaw gateway after install. |
| git | \`engram connect git --discover\`, then \`--roots=\` with their picks | See below the table. |
| gmail | Secret handoff below, then \`engram connect gmail\` | App Password via \`engram auth gmail\`. |
| calendar | Secret handoff below, then \`engram connect calendar\` | iCal URL via \`engram auth calendar\`. |

*For git: run \`engram connect git --discover\` to find repo roots, show them, ask which to
include, then \`engram connect git --roots=path1,path2\`. If discovery finds nothing, ask
for explicit paths.*

### Secret handoff (gmail + calendar)

The credential goes into the human's terminal. You never see it.
1. **Tell them what to grab.** Gmail: a Google App Password from
   myaccount.google.com/apppasswords (needs 2-factor). Calendar: the "Secret address in
   iCal format" from calendar.google.com → Settings → their calendar → Integrate calendar.
2. **Tell them to run \`engram auth gmail\`** (or \`engram auth calendar\`) in their own
   terminal and paste the credential into engram's prompt.
3. **Wait for "done."** Then \`engram doctor --json\` to confirm \`auth\` is true.
4. **Then \`engram connect <source>\`** to wire it up.

If auth's still false after their step, ask them to retry — don't debug the paste, and
never ask them to share the credential here.

## After onboarding — how the human "uses" engram (through you)

You read their memory and relay it in plain language:

    engram today                     today's narrated memory
    engram <DD.M.YYYY> [budget]      a specific day (e.g. engram 29.5.2026); bigger budget = deeper
    engram find "..."                where a topic appears across their memory
    engram note "..." [addr ...]     write back; naming addresses links memories together

Run \`engram skill\` anytime for the full day-to-day usage protocol.

## When things fail

| Failure | What to do |
|---|---|
| \`installed: false\` for claude/codex/openclaw | Tell the human — don't try to install the host for them. |
| \`auth: false\` after \`engram auth <source>\` | Ask them to retry in their terminal. |
| \`engram connect\` exits non-zero | Read \`engram doctor --json\`, report the failing field in plain English. |
| \`git --discover\` returns no roots | Ask for explicit paths, pass via \`--roots=\`. |
| OpenClaw hook doesn't fire after connect | They forgot to restart the gateway. |

If a step fails twice, stop and share the doctor output with the human. Don't loop.

## Privacy

This folder/program contains only code — no personal data. The human's data lives in
\`~/.engram/\` on their own machine and never leaves it.
`;
