#!/usr/bin/env bun
// Engram CLI. TTY-aware, agent-friendly.
//
// Output modes:
//   TTY     → pretty, colored, human-scannable
//   piped   → JSON with envelope { ok, data, meta } (or { ok:false, error } on failure)
//
// Exit codes:
//   0   → success
//   1   → user error (no such lego, bad token, etc.)
//   2   → system error (DB unreadable, etc.)
//
// Grain is inferred from the coord's prefix (W- week, D- day, S- session).

import {
  openDb,
  defaultDbPath,
  getLatestLego,
  insertEvent,
} from "../db";
import type { Event, Lego } from "../types";
import {
  prettyLegoList,
  prettyLegoView,
  prettyCompactLegoView,
  prettyEventView,
  prettyRawEvents,
  prettySubjects,
  prettyCoverage,
  prettyCoverageMatrix,
  prettyDirtyLegos,
  deriveRawSummary,
} from "./fmt";
import { buildCompactLegoView } from "./compact-view";
import { renderWorkspace } from "./workspace";
import type { WorkspaceArgs } from "./workspace";
import { getCliSessionId } from "../verbs/session";
import { maybeLogAgentRead } from "../verbs/auto-log";
import {
  handleVersion,
  handleStats,
  handleConfig,
  handleDirty,
  handleSubjects,
  handleList,
  handleSubject,
  handleCoverage,
  handleStatus,
  handleSnapshot,
  handleRaw,
  handleSkill,
  handlePrevNext,
  handleEventDrilldown,
  handleRange,
  handleNote,
  HandlerError,
} from "../verbs/handlers";
import { buildInjection } from "./commands/snapshot-render";
import { renderSystem } from "./commands/system";
import { SKILL_TEXT } from "./skill-text";
import { ONBOARDING_TEXT } from "./onboarding-text";
import { nowSeconds, setSimulatedTime } from "../clock";
import { resolveToken, resolveGrainAlias, parseWindow } from "./token";
import { parseTreeCoord, lookup as lookupTreeCoord, legoToDateCoord, legoCoordToDate } from "../render/tree-coord";
import { serializeCoord } from "../orchestrator/coord";
import { insertNote, lcaOf } from "../db/notes";
import { getLastReadContext } from "./workspace-derivers";
import { resolveNoteCoord, renderNoteView, isNoteCoord } from "../render/note-view";
import { renderTreeViewWithFallback, renderMonthView, renderYearSpine } from "../render/tree-view";
import { renderSearch } from "../render/search-view";
import { redact } from "../render/redact";
import { dateCoordOfTs } from "../render/snapshot-view";
import { loadConfig, saveConfig, configPath, DEFAULT_CONFIG } from "../config";
import { loadDotEnv } from "../dotenv";
import { NOTE_TYPES } from "../events/predicates";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";
import { runArchiveCommand } from "./commands/archive";
import { connectorMap } from "../connectors/index";

const JSON_MODE = !process.stdout.isTTY;

// =====================
// Envelope helpers
// =====================

type OutMeta = Record<string, unknown> | undefined;

// ok() has two paths:
//   legacy  → pass `data` + optional `prettyStr` + optional `meta`. JSON mode
//             emits `{ok, data, meta}`; TTY prints `prettyStr` or falls back
//             to JSON-pretty'd data.
//   ERP shell → pass `data` + `prettyStr` (ignored in JSON mode) + optional
//               `meta` + a `WorkspaceArgs` bag. When `workspace` is present
//               we render through renderWorkspace(): TTY prints the boxed
//               screen, JSON mode prints the structured {ok, screen, data}.
//
// Callers that already rendered their content to a string should prefer the
// workspace path for user-facing read/write commands (HOME, MEMORY, DIRECTORY,
// SEARCH, COMPOSE, PROTOCOL). Admin/ops commands (stats, narrate, adapter,
// config, init, ingest, help) keep the legacy path — they're not agent-
// workflow surfaces.
function ok(
  data: unknown,
  prettyStr?: string,
  meta?: OutMeta,
  workspace?: WorkspaceArgs,
): void {
  if (workspace) {
    const { tty, json } = renderWorkspace(workspace);
    if (JSON_MODE) {
      console.log(JSON.stringify(json, null, 2));
    } else {
      console.log(tty);
    }
    // `data`/`prettyStr`/`meta` are intentionally unused in the workspace
    // path — the workspace bag is authoritative. Referencing here to silence
    // strict-unused warnings in case callers pass extras for symmetry.
    void data;
    void prettyStr;
    void meta;
    return;
  }
  if (JSON_MODE) {
    const env: Record<string, unknown> = { ok: true, data };
    if (meta) env.meta = meta;
    console.log(JSON.stringify(env, null, 2));
  } else {
    console.log(prettyStr ?? JSON.stringify(data, null, 2));
  }
}

function fail(code: string, message: string, exit: 1 | 2 = 1): never {
  if (JSON_MODE) {
    console.log(JSON.stringify({ ok: false, error: { code, message } }, null, 2));
  } else {
    console.error(message);
  }
  process.exit(exit);
}

function emitWorkspace(ws: WorkspaceArgs) {
  return ok(null, undefined, undefined, ws);
}

// =====================
// Dispatched verbs (CI guard)
// =====================

// Every top-level CLI verb that hits the dispatcher. The kind-coverage CI
// guard test asserts that every verb here is either in AUTOLOG_EXEMPT or
// in KIND_BY_CMD (both in src/verbs/auto-log.ts). Adding a new verb here
// without classifying it fails the test loudly. Note types are auto-logged
// as exempt via NOTE_TYPES inside AUTOLOG_EXEMPT.
export const DISPATCHED_VERBS: readonly string[] = [
  // Reads
  "today", "yesterday", "this-week", "last-week", "week", "day", "session",
  "sessions", "prev", "next",
  "search", "find", "map", "last", "subject", "subjects", "raw", "events", "list", "dirty",
  "snapshot", "stats", "coverage", "status",
  // Writes — exempt
  "note", ...NOTE_TYPES,
  // Setup / ops — exempt
  "skill", "config", "init", "help", "ingest", "adapter", "narrate",
  "install-hook", "uninstall-hook", "auth", "catchup", "doctor", "connect",
  "disconnect", "archive", "version", "--version", "-v", "-h", "--help",
  "daemon", "serve", "backfill-active",
  "scan", "review-filters", "backfill-reply-history",
  "filter-undismiss", "filter-decide", "filter-set",
  // Agent control-panel surface (UX redesign): system readout, config set,
  // name-keyed spam triage.
  "system", "set", "review",
];

// =====================
// Flag parsing
// =====================

// Strict per-branch flag validation. Any flag not in the allowlist (and not
// --help/-h, which are always permitted) is rejected loudly. Branches that
// pass flags through to subprocesses (daemon, adapter, narrate) do not call
// this — they need passthrough semantics.
function requireFlags(flags: Record<string, string | boolean>, allowed: string[]): void {
  const extras = Object.keys(flags).filter((k) => !allowed.includes(k) && k !== "help" && k !== "h");
  if (extras.length > 0) {
    fail(
      "UNKNOWN_FLAG",
      `unknown flag${extras.length > 1 ? "s" : ""}: ${extras.map((k) => "--" + k).join(", ")}. try: engram help`,
    );
  }
}

/**
 * If the caller passed `--help`/`-h` on a typed branch, print either the
 * subcommand-specific help (if `cmd` is set and we have an entry for it) or
 * the global SKILL + HELP text, and return true so the branch can early-
 * return. Put at the top of every typed branch (after requireFlags) so help
 * takes precedence over command execution.
 */
function maybeShowHelp(flags: Record<string, string | boolean>, cmd?: string): boolean {
  if (flags.help || flags.h) {
    if (cmd && SUBCOMMAND_HELP[cmd]) {
      console.log(SUBCOMMAND_HELP[cmd]);
    } else {
      console.log(SKILL_TEXT);
      console.log("\n" + "=".repeat(78) + "\n");
      console.log(HELP_TEXT);
    }
    return true;
  }
  return false;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const stripped = a.slice(2);
      const eqIdx = stripped.indexOf("=");
      if (eqIdx !== -1) {
        flags[stripped.slice(0, eqIdx)] = stripped.slice(eqIdx + 1);
        continue;
      }
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[stripped] = next;
        i++;
      } else {
        flags[stripped] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// =====================
// Coord resolution
// =====================

// grainFromCoord and resolveToken are imported from ./token

// `showLego` (lego + structural neighbors + event_ids) lives in src/verbs/
// handlers.ts now — imported above. Pure data assembly, no rendering, used
// by both the CLI's renderLegoLegacy path and the HTTP server.

/**
 * Legacy pretty-path renderer for a lego deep-dive. Takes the structured
 * record returned by `showLego()`. By default, emits the compact envelope
 * (Format F: summary + content + shape + cite + graph refs + prior_notes).
 * `--full` restores the verbose envelope with full lego + children objects.
 *
 * JSON mode emits `{ok, data, meta?}`; TTY prints the composed pretty string.
 */
function renderLegoLegacy(
  data: { lego: Lego; children: Lego[]; parent?: Lego; prev?: Lego; next?: Lego; event_ids: string[] },
  flags: Record<string, string | boolean>,
  db: any,
  meta?: OutMeta,
): void {
  // flags.full is `true` when `--full` is passed with no value, or a string
  // when `--full <val>`. Either way, only absence routes to compact.
  if (!flags.full) {
    const is_fallback = Boolean(meta && (meta as any).is_fallback);
    const fallback_note = is_fallback
      ? ((meta as any).fallback_note as string | undefined)
      : undefined;
    const compact = buildCompactLegoView(data, db, {
      is_fallback,
      fallback_note,
      include_timeline: Boolean(flags["timeline"]),
    });
    const pretty = prettyCompactLegoView(compact, flags);
    const metaAny = (meta ?? {}) as any;
    const envelope: Record<string, unknown> = {
      requested_coord: metaAny.requested_coord ?? compact.coord,
      resolved_coord: metaAny.resolved_coord ?? compact.coord,
      ...compact,
      ...(meta ?? {}),
    };
    if (is_fallback && metaAny.requested_coord && metaAny.resolved_coord) {
      envelope.content = `FALLBACK: requested ${metaAny.requested_coord}, showing ${metaAny.resolved_coord}\n\n${(compact as any).content ?? ""}`;
    }
    const topMeta: OutMeta = is_fallback
      ? { is_fallback: true, requested_coord: metaAny.requested_coord }
      : undefined;
    ok(envelope, pretty, topMeta);
    return;
  }
  const is_fallback = Boolean(meta && (meta as any).is_fallback);
  const fallback_note = is_fallback
    ? ((meta as any).fallback_note as string | undefined)
    : undefined;
  const pretty = prettyLegoView(data, flags, { fallback_note });
  const metaAny = (meta ?? {}) as any;
  const envelope: Record<string, unknown> = {
    requested_coord: metaAny.requested_coord ?? data.lego.coord,
    resolved_coord: metaAny.resolved_coord ?? data.lego.coord,
    lego: data.lego,
    children: data.children,
    parent: data.parent,
    event_ids: data.event_ids,
    ...(meta ?? {}),
  };
  if (is_fallback && metaAny.requested_coord && metaAny.resolved_coord) {
    const origContent = (data.lego as any).content ?? "";
    envelope.lego = {
      ...data.lego,
      content: `FALLBACK: requested ${metaAny.requested_coord}, showing ${metaAny.resolved_coord}\n\n${origContent}`,
    };
    envelope.content = `FALLBACK: requested ${metaAny.requested_coord}, showing ${metaAny.resolved_coord}\n\n${origContent}`;
  }
  const topMeta: OutMeta = is_fallback
    ? { is_fallback: true, requested_coord: metaAny.requested_coord }
    : undefined;
  ok(envelope, pretty, topMeta);
}

// =====================
// Unified tree read — budget + fallback-to-latest
// =====================

/** Parse an optional budget positional (`engram <coord> [budget]`). Returns
 *  undefined when absent or non-numeric, so the renderer keeps its own default. */
/** The per-read default budget: config read_budget when set (the knob existed but was
 *  consumed NOWHERE until 2026-08-08 — decorative). Positional always wins. A bigger
 *  default makes the ▣ record tier engage on ordinary reads, not only explicit 30k ones. */
function cfgReadBudget(): number | undefined {
  try { return loadConfig().read_budget ?? undefined; } catch { return undefined; }
}

function parseBudget(arg: string | undefined): number | undefined {
  if (!arg) return undefined;
  // Accept the documented "30k" form — bare parseInt would silently read it
  // as 30 tokens, the shallowest tree instead of a deep dive.
  const m = arg.match(/^(\d+(?:\.\d+)?)([kK])?$/);
  if (!m || m[1] === undefined) return undefined;
  const n = parseFloat(m[1]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

// renderTreeViewWithFallback (the CLI's single read chokepoint: budget +
// fallback-to-nearest) moved to src/render/tree-view.ts so both this dispatcher
// AND src/cli/commands/snapshot-render.ts (buildInjection, reachable from
// handlers.ts) can import it without a CLI↔handlers import cycle. Imported above.

// =====================
// Help
// =====================

const HELP_TEXT = `engram — fractal memory over your digital life

SETUP (one-time per machine)
  engram init                     → write ~/.engram/config.json (edit as needed)
  engram config                   → print current config
  engram doctor [--json]          → per-source status probe (install/auth/freshness)
  engram connect <source>         → wire one source (claude|codex|openclaw|gmail|calendar|git)
  engram disconnect <source>      → remove a source's wiring
  engram auth gmail               → interactive Gmail IMAP setup (~/.engram/gmail.creds.json)
  engram auth calendar            → interactive Calendar iCal setup (~/.engram/calendar.creds.json)
  engram catchup [--days N]       → decide how far back to ingest (interactive or --days N)

DATA IN (one contract: JSONL Events on stdin)
  engram adapter claude  | engram ingest   → local Claude transcripts
  engram adapter git     | engram ingest   → local git repos
  engram adapter gmail   | engram ingest   → gmail thread JSON dumps
  <anything producing Event JSONL> | engram ingest

NARRATION (after ingest)
  engram narrate                  → run atom→session→day→week pipeline over DB
  engram narrate 30 12 3          → with explicit budgets

READ — the memory is a tree of date-path addresses (week → day → clusters → atoms)
  engram                          → today's tree (the same screen the session-start hook injects)
  engram <address> [budget]       → read any node; budget = zoom dial (bigger number = deeper tree)
      engram 29.5.2026                a day: breadcrumb + summary + children as headlines+addresses
      engram 29.5.2026.2.3            drill DOWN by appending .N — up = drop the last segment
      engram 29.5.2026 30k            deep dive: the day expanded down to verbatim atoms
      engram W.29.5.2026              the week containing that date
      engram 2026 8k                  THE YEAR SPINE: the whole year, one line per day
      engram today | yesterday        relative day
      A missing day answers with the nearest narrated one, labeled
      "(nearest available — you asked for X)".

FIND
  engram find "query" [limit]
      One search over everything — narrated tree + raw events + agent notes —
      recency-first. Hits come back as names + addresses; read any with
      "engram <address>". No scopes, no filters.
  engram map "topic"
      The span at a glance for ONE topic: month heat strip + the hot weeks in
      time order with their narrated headlines + the LATEST word on the topic.
      find locates a needle; map tells the thread's story.
  engram last "topic"
      The thread's terminal state: the newest strong records, newest first.
      Statuses ship from here — the last word beats an old plan.

WRITE
  engram note "text" [addr …]     → write back; naming 2+ addresses LINKS those memories (📝)
  engram decision|observation|alias|correction|project|relationship|report "text"
                                  → typed shortcuts, same shape, pre-classified
  Run "engram skill" for when to use which verb.

SYSTEM
  engram system                   → control panel: daemon · connectors · config (secret-masked)
  engram set <key> <value>        → write one allow-listed config field (timezone, name, …)
  engram review                   → triage noisy chats by NAME (apply: engram review <src> "<name>" yes|no)
  engram stats                    → DB row totals
  engram coverage [--range A..B]  → per-source event counts + date ranges (or day × source matrix)
  engram status                   → daemon health + watermarks + dirty backlog
  engram dirty                    → legos awaiting re-narration (diagnostic)
  engram raw [--source S] [--limit N] → raw event feed (diagnostic; engram events = alias)
  engram snapshot [--hook-json|--json] [--max-tokens N]
                                  → session-start injection: header (freshness · doorways) + today's tree
  engram subjects                 → list most-touched subjects with event counts
  engram skill                    → print the agent protocol / skill text
  engram daemon [--catchup N] [--interval N]  → start the ingest+narrate poll loop
  engram archive [--force] [--dest path]      → archive the current DB
  engram backfill-active                      → retag raw_events with active per current identity
  engram install-hook [--host auto|claude-code|codex|cursor|openclaw] [--dry-run]
                                  → wire up snapshot injection in the detected agent host
  engram uninstall-hook [--host auto|...] [--dry-run]
                                  → remove the engram snapshot hook wiring
  engram version                  → print the engram version
  engram help                     → this text

OUTPUT
  Read/find/note verbs emit readable TEXT — even piped. The CLI is the agent
  API: shell out and read the text directly. Ops verbs (doctor, catchup,
  snapshot --hook-json) keep --json for tooling.

EXAMPLES
  engram                                   # today's tree — where things stand
  engram yesterday                         # yesterday at a glance
  engram 29.5.2026 30k                     # one day, expanded down to atoms
  engram find "narrator prompt"            # find anything about the narrator
  engram note "the regression traces to the retry refactor" 12.5.2026.3 4.5.2026.1
`;

// Per-subcommand help, rendered by maybeShowHelp(flags, cmd). Keep each entry
// short — just the usage line + flag list + a tiny note on shape. The global
// SKILL + HELP text is always reachable via bare `engram --help`.
const SUBCOMMAND_HELP: Record<string, string> = {
  list: `engram list [grain] [--limit N]

Browse the latest N legos of a given grain.

Args:
  grain             day | week | session  (default: day)

Flags:
  --limit <N>       How many to show (default: 20)

JSON shape: array of {coord, grain, summary, when, view}.`,

  search: `engram search "<query>" [--grain G] [--limit N] [--scope raw|legos|both]

FTS5 full-text search over narrated legos and raw events.

Flags:
  --scope           raw | legos | both   (default: both)
  --grain <G>       restrict lego hits to a single grain
  --limit <N>       max hits per side

Query syntax:
  "exact phrase"    match the full phrase
  prefix*           match words starting with prefix
  foo bar           both words must appear (implicit AND)
  "foo" OR "bar"    either phrase
  NOT foo           exclude

Default scope=both returns {legos, raw}; --scope legos returns a flat array.`,

  find: `engram find "<query>" [limit]

One-shot TEXT search across narrated legos + raw events, recency-first.

Args:
  query             Keywords (multi-word auto-ORs; quote a phrase, prefix* for
                    wildcard; hyphenated/dotted queries are sanitized, never crash)
  limit             Optional trailing integer — max hits (default 12)

Each hit shows a date-coord / breadcrumb + a keyword snippet. Drill any coord
with \`engram <date>\` for the full tree.
TEXT only — the agent reads it directly (no JSON envelope, no --scope/--source).`,

  map: `engram map "<topic>" [window] [budget]

The span at a glance for ONE topic: a month heat strip, the hot weeks in time
order carrying their narrated headlines (with the hottest day and record inside
each), quiet stretches collapsed, and a LATEST tail — the memory's last words
on the topic. find locates a needle; map tells the thread's story.

THE MAP ZOOMS: add a window address — a month (8.2024), a week (W.18.8.2024),
or a day (18.8.2024) — to get that stretch as the regular tree view with the
topic's heat steering it: hot rows open up, the hottest records inline ▣, and
a THE STORY CONTINUES tail carries the topic's last word AFTER the window.

Args:
  topic             What to map (a person, a project, a thread)
  window            Optional month/week/day address to zoom into
  budget            Optional size dial (e.g. 12k) — more weeks / deeper window

Requires the meaning index (built at narration time); when it's absent this
verb points you at \`find\` instead.`,

  last: `engram last "<topic>"

The thread's terminal state, cheap: the newest strong records on the topic,
date-descending with verbatim lines. One command answers "what's the last
word on this" — every status ships from here, never from an old plan.

Args:
  topic             The thread to check (a promise, a person, a project)

Requires the meaning index; when absent it points you at \`find\`.`,

  subject: `engram subject <id> [--kind K] [--grain G] [--limit N]

List legos that touch a given subject.

Args:
  id                Subject id, optionally as kind:id (e.g. project:TrueTTS)

Flags:
  --kind <K>        Filter by subject kind (person, project, …)
  --grain <G>       Restrict to a single grain
  --limit <N>       Max legos

JSON shape: array of {coord, grain, summary, when, view}.`,

  dirty: `engram dirty

List every lego currently in state='dirty' (pending re-narration by the daemon).

JSON shape: array of {coord, grain, dirty_since, content_len} with meta.count.`,

  raw: `engram raw [--limit N] [--source S] [--type T] [--subject id] [--since unix] [--until unix] [--asc] [--compact]

Raw events. Also available as: engram events

Flags:
  --limit <N>       Max rows (default: 30)
  --source <S>      claude | git | gmail | calendar | agent | engram
  --type <T>        Event type (agent_read is excluded unless you pass this)
  --subject <id>    Filter by subject id
  --since <unix>    Lower ts bound (unix seconds)
  --until <unix>    Upper ts bound (unix seconds)
  --asc             Oldest-first (default: newest-first)
  --compact         Return {id, ts, source, type, summary} only — drop payload`,

  status: `engram status

Daemon health + watermarks + dirty backlog + next-poll estimate.

JSON shape: {daemon_running, daemon_pid, lockfile, watermarks, dirty_count, next_poll_ts, replay_cursor}.`,

  coverage: `engram coverage [--range D-A..D-B]

Per-source event counts + date ranges. --range returns a day × source matrix.

Flags:
  --range <D-A..D-B>    Day × source count matrix over the window.`,

  snapshot: `engram snapshot [--hook-json | --json] [--max-tokens N]

~1500-token briefing of recent activity. Designed to be injected into a
Claude Code session as context at SessionStart + PreCompact.

Output modes:
  (none)         Plain text briefing (default — what hooks capture from stdout)
  --hook-json    {"context": "<escaped text>"} — Claude Code hook envelope
  --json         {"ok": true, "data": {...}} — structured envelope with full data shape

Flags:
  --max-tokens <N>   Cap output size (default 2000). Progressive-drop pipeline
                     trims HOT SUBJECTS, older days, note previews, etc., in
                     priority order; floor case emits briefing + freshness +
                     doorways + rule only.

Note: unlike other commands, snapshot always emits text by default even when
piped. Structured consumers must pass --json or --hook-json explicitly.`,

  "install-hook": `engram install-hook [--host <auto|claude-code|codex|cursor|openclaw>] [--dry-run]

Wire up the engram snapshot hook in whichever agent host you're running, without
hand-editing JSON.

Modes picked automatically from the detected host:
  claude-code (plugin installed) → no-op ("plugin")
  claude-code (no plugin)        → merge into ~/.claude/settings.json
  codex / cursor / unknown       → print the AGENTS.md one-liner contract

Flags:
  --host <h>        Force a host instead of auto-detecting.
  --dry-run         Show what would change without writing anything.

Always writes/updates ~/.engram/AGENTS.md with the cross-host contract.
Idempotent — safe to re-run.`,

  "uninstall-hook": `engram uninstall-hook [--host <auto|claude-code|codex|cursor|openclaw>] [--dry-run]

Remove the engram snapshot hook wiring. For plugin-managed installs, prints
the /plugin uninstall command (settings-json is not touched there).

Flags:
  --host <h>        Force a host instead of auto-detecting.
  --dry-run         Show what would change without writing anything.`,

  system: `engram system

The single control panel — daemon liveness + per-source watermarks + connector
state (installed / configured / auth / last poll) + the user-visible config.

Secrets are masked (calendar URL + phone show "set ✓"). TEXT output the agent reads directly. Read-only.`,

  set: `engram set <key> <value>

Write ONE allow-listed config field. Config-only (no DB).

Allowed keys:
  user.timezone        IANA tz, e.g. Asia/Jerusalem   (alias: timezone)
  user.primary.name    the user's display name          (alias: name)
  daemon.catchup_days  how far back catchup reaches      (alias: catchup_days)
  model                narration model (PRODUCTION-LOCKED — warns, but allowed)
  read_budget          chars per single tree-node read
  injection_budget     chars injected at session start

Numeric keys (catchup_days/read_budget/injection_budget) must be whole numbers.
Any other key is rejected. Secrets/filter-rules/source-wiring are NOT settable
here — use the dedicated auth/connect/review commands.`,

  review: `engram review                           — list noisy chats to triage
engram review gmail "<name>" <yes|no>  — apply one decision

Name-keyed spam triage. With no args, lists drift-surfaced chats you've received
from but never engaged with, BY NAME, plus the directive to ask the user via
AskUserQuestion. Then apply each pick by the name shown:
  yes → hide it (writes a filter rule; re-narrates affected days)
  no  → keep it (won't ask again)

The name is the handle.`,
};

async function main() {
  // Load `~/.engram/.env` BEFORE any consumer reads process.env. install.sh
  // writes ENGRAM_MODEL/OLLAMA_HOST there; without this call those values
  // would silently never apply (Bun only auto-loads `.env` from CWD). Shell
  // env still wins — see src/dotenv.ts.
  loadDotEnv();

  // ENGRAM_NOW: pin engram's clock to a past instant for AS-OF / benchmark reads, so every
  // read path clips to memory strictly before that time (engram never "remembers the future").
  // Unset in production → live wall-clock, no clipping. Must run before any DB open or read.
  if (process.env.ENGRAM_NOW) {
    const t = parseInt(process.env.ENGRAM_NOW, 10);
    if (Number.isFinite(t) && t > 0) setSimulatedTime(t);
  }

  const args = process.argv.slice(2);
  const { positional, flags } = parseFlags(args);
  const first = positional[0];

  // Global --help / -h (no subcommand): print HELP_TEXT and exit before opening DB.
  // Note: `-h` is not parsed by parseFlags (single-dash) so it lands in positional[0].
  // Subcommand-scoped --help is handled inside each branch via maybeShowHelp().
  if ((positional.length === 0 && (flags.help || flags.h)) || first === "-h") {
    console.log(HELP_TEXT);
    return;
  }

  // engram version / --version / -v — print the package version and exit.
  // Runs BEFORE any DB open or coord resolution so it's a zero-side-effect probe.
  if (first === "version" || first === "--version" || first === "-v" || flags.version) {
    const r = handleVersion();
    if (JSON_MODE) ok(r.data, undefined, r.meta);
    else console.log(r.prettyStr ?? "");
    return;
  }

  // engram backfill-active — retag all raw_events with active per current identity.
  // Built for users who add aliases after initial ingest and want existing events retagged.
  // Must run BEFORE DB open (opens its own handle inside runBackfillActive).
  if (first === "backfill-active") {
    if (flags.help || flags.h) {
      console.log(`engram backfill-active — retag all raw_events with active per current identity

Usage:
  engram backfill-active [--json]

Walks every raw_event and sets active=1/0 using the current identity (config primary + aliases).
Gmail events from or to the user's emails → active=1. Calendar → active=0. All others → active=1.
Legos that may be affected are marked dirty for re-narration.

Flags:
  --json    Output result as JSON`);
      process.exit(0);
    }
    const { runBackfillActive } = await import("./commands/backfill-active");
    const result = await runBackfillActive();
    if (JSON_MODE || flags.json) {
      console.log(JSON.stringify({ ok: true, data: result }, null, 2));
    } else {
      console.log(`tagged ${result.tagged} events, skipped ${result.skipped}`);
      if (result.tagged > 0) {
        console.log(`legos marked dirty for re-narration on next narrate cycle`);
      }
    }
    process.exit(0);
  }

  // engram backfill-reply-history gmail [--days N] — seed reply_history.
  // Gmail: IMAP envelope-only fetch over [Gmail]/All Mail.
  if (first === "backfill-reply-history") {
    if (flags.help || flags.h) {
      console.log(`engram backfill-reply-history — seed reply_history table

Usage:
  engram backfill-reply-history gmail [--days 180] [--json]

Gmail uses IMAP envelope-only fetch (cheap, ~30× lighter than full source fetch).
Idempotent — re-run safely; upsert keeps MAX(last_replied_ts).

Flags:
  --days N    Lookback window for gmail (default 180)
  --json      Output result as JSON`);
      process.exit(0);
    }
    const sub = positional[1];
    if (sub !== "gmail") {
      fail("USAGE", "engram backfill-reply-history gmail [--days N]");
    }
    const { runBackfillReplyHistory } = await import("./commands/backfill-reply-history");
    const days = flags.days ? Number(flags.days) : undefined;
    const result = await runBackfillReplyHistory({ source: sub, days });
    if (JSON_MODE || flags.json) {
      console.log(JSON.stringify({ ok: true, data: result }, null, 2));
    } else {
      console.log(`inserted ${result.inserted} reply_history rows for ${sub}`);
    }
    process.exit(0);
  }

  // engram filter-decide — resolve a PENDING REVIEW candidate.
  //   engram filter-decide gmail <conversation_key> <yes|no>
  //   engram filter-decide --all <yes|no>
  if (first === "filter-decide") {
    if (flags.help || flags.h) {
      console.log(`engram filter-decide - resolve a PENDING REVIEW candidate

Usage:
  engram filter-decide gmail "<name>" <yes|no>
  engram filter-decide --all <yes|no>

  Pass the chat/sender by its NAME (as shown in the PENDING REVIEW briefing);
  engram resolves it to the underlying chat and confirms by name. The raw
  conversation key still works too, for scripts.

  yes  -> write a filter rule (silently exclude this sender from now on).
          Affected recent days are marked dirty AND re-narrated inline so
          your timeline is correct before the command returns. Pass
          --no-cascade to skip inline re-narration (queue dirty and exit fast;
          rerun scripts/cascade-dirty.ts manually).
  no   -> dismiss the candidate (it will not re-surface in PENDING REVIEW).

Flags:
  --all          Apply the decision to every current pending candidate.
  --no-cascade   Skip inline re-narration after a yes; just queue dirty.
  --json         Output result as JSON`);
      process.exit(0);
    }
    const all = Boolean(flags.all);
    const noCascade = Boolean(flags["no-cascade"]);
    let decision: string | undefined;
    let src: string | undefined;
    let key: string | undefined;
    if (all) {
      decision = positional[1];
    } else {
      src = positional[1];
      key = positional[2];
      decision = positional[3];
    }
    if (decision !== "yes" && decision !== "no") {
      fail(
        "USAGE",
        all
          ? "engram filter-decide --all <yes|no>"
          : "engram filter-decide gmail <conversation_key> <yes|no>",
      );
    }
    const { runFilterDecide } = await import("./commands/filter-decide");
    const result = await runFilterDecide({
      source: src,
      key,
      decision: decision as "yes" | "no",
      all,
      cascade: !noCascade,
    });
    if (JSON_MODE || flags.json) {
      console.log(JSON.stringify({ ok: true, data: result }, null, 2));
    }
    process.exit(0);
  }

  if (first === "filter-set") {
    if (flags.help || flags.h) {
      console.log(`engram filter-set — hide or show a specific Gmail sender

Usage:
  engram filter-set gmail <sender-email> <hide|show>

  hide  -> add a filter rule so this sender is excluded from the timeline.
  show  -> remove that rule so the sender is included again.

  No inline re-narration. Use this to apply the user's picks from a
  --full catchup review; the catchup --resume re-narrates the window under
  the final rules. (For an immediate single-sender re-narration, use
  engram filter-decide.)

Flags:
  --json   Output result as JSON`);
      process.exit(0);
    }
    const src = positional[1];
    const value = positional[2];
    const decision = positional[3];
    if (src !== "gmail" || !value || (decision !== "hide" && decision !== "show")) {
      fail("USAGE", "engram filter-set gmail <sender-email> <hide|show>");
    }
    const { runFilterSet } = await import("./commands/filter-set");
    const result = await runFilterSet({
      source: src as "gmail",
      value: value as string,
      decision: decision as "hide" | "show",
    });
    if (JSON_MODE || flags.json) {
      console.log(JSON.stringify({ ok: true, data: result }, null, 2));
    }
    process.exit(0);
  }

  // engram filter-undismiss <source> <key> — reverse a prior `filter-decide … no`.
  if (first === "filter-undismiss") {
    if (flags.help || flags.h) {
      console.log(`engram filter-undismiss — reverse a prior dismissal

Usage:
  engram filter-undismiss gmail <conversation_key>

Removes the entry from filter_dismissed so the conversation can resurface in
PENDING REVIEW again if the drift gates still match. Exits 1 if no matching
dismissal exists.`);
      process.exit(0);
    }
    const src = positional[1];
    const key = positional[2];
    if (!src || !key) {
      fail("USAGE", "engram filter-undismiss gmail <conversation_key>");
    }
    const { runFilterUndismiss } = await import("./commands/filter-undismiss");
    await runFilterUndismiss({ source: src, key });
    process.exit(0);
  }

  // archive must run BEFORE opening the primary DB connection — it checkpoints,
  // closes its own handle, then renames the file. A live primary handle would
  // leave the renamed path orphaned on non-APFS filesystems.
  if (first === "archive" && (flags.help || flags.h || positional[1] === "help")) {
    console.log(`engram archive — archive the current DB to ~/.engram/archive/

Usage:
  engram archive [--force] [--dest <path>] [--json]

Flags:
  --force          Bypass daemon lockfile check
  --dest <path>    Custom archive destination (default: ~/.engram/archive/)
  --json           Output result as JSON`);
    process.exit(0);
  }

  if (first === "archive") {
    const result = await runArchiveCommand({
      force: Boolean(flags.force),
      dest: flags.dest ? String(flags.dest) : undefined,
    });
    if (!result.ok) {
      if (JSON_MODE) {
        console.log(JSON.stringify({ ok: false, error: { code: "ARCHIVE_FAILED", message: result.error ?? "archive failed" } }, null, 2));
      } else {
        console.error(result.error ?? "archive failed");
      }
      process.exit(1);
    }
    const msg = `archived → ${result.archivedPath}\nfiles moved: ${result.files.join(", ")}`;
    if (JSON_MODE) {
      console.log(JSON.stringify({ ok: true, data: result }, null, 2));
    } else {
      console.log(msg);
    }
    process.exit(0);
  }

  if (first === "auth") {
    const sub = positional[1];
    if (sub === "--help" || sub === "help" || (!sub && flags.help)) {
      console.log(`engram auth gmail — set up Gmail IMAP credentials

Usage:
  engram auth gmail     Interactive prompt, writes ~/.engram/gmail.creds.json

See: https://myaccount.google.com/apppasswords to generate an App Password.`);
      process.exit(0);
    }
    if (sub === "gmail") {
      const { runAuthGmail } = await import("./commands/auth");
      const result = await runAuthGmail();
      if (JSON_MODE) console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    }
    if (sub === "calendar") {
      if (flags.help || flags.h) {
        console.log(`engram auth calendar — set up Google Calendar iCal credentials

Usage:
  engram auth calendar     Interactive prompt, writes ~/.engram/calendar.creds.json

Provide a private iCal URL from Google Calendar (Settings → Export → iCal format).
The URL is verified by fetching it and checking for at least one VEVENT.`);
        process.exit(0);
      }
      const { runAuthCalendar } = await import("./commands/auth");
      const result = await runAuthCalendar();
      if (JSON_MODE) console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    }
    console.error(`unknown auth subcommand: ${sub ?? "(none)"}. try: engram auth gmail|calendar`);
    process.exit(2);
  }

  // install-hook / uninstall-hook — setup verbs that mutate host config
  // (Claude Code settings.json, ~/.engram/AGENTS.md). No engram DB needed.
  if (first === "install-hook" || first === "uninstall-hook") {
    requireFlags(flags, ["host", "dry-run"]);
    if (maybeShowHelp(flags, first)) return;
    const { runInstallHook } = await import("./commands/install-hook");
    const rawHost = flags.host;
    const host = typeof rawHost === "string"
      ? (rawHost as "claude-code" | "codex" | "cursor" | "openclaw" | "auto")
      : "auto";
    const uninstall = first === "uninstall-hook";
    const res = await runInstallHook({
      host,
      uninstall,
      dryRun: Boolean(flags["dry-run"]),
    });
    if (!res.ok) fail(uninstall ? "UNINSTALL_FAILED" : "INSTALL_FAILED", res.message);
    if (JSON_MODE) {
      ok(res);
    } else {
      console.log(res.message);
      for (const f of res.changed) console.log(`  wrote: ${f}`);
    }
    return;
  }

  // Bare `engram` — FRESH-MACHINE arm only, pre-DB. A truly fresh machine
  // (no `~/.engram/.onboarded` sentinel) gets the onboarding doc WITHOUT opening
  // (creating) an empty DB. The sentinel is written by the first successful
  // `engram connect <source>` (see connect.ts:writeSentinelIfFirst). `homedir()`
  // honours the `HOME` env override, which is how the sandbox harness + tests
  // flip state. The RETURNING-user arm does NOT return here — it falls through
  // to open the DB and render today's tree in the post-DB `!first` HOME block.
  if (!first) {
    requireFlags(flags, []);
    if (maybeShowHelp(flags)) return;
    const sentinelPath = join(homedir(), ".engram", ".onboarded");
    if (!existsSync(sentinelPath)) {
      console.log(ONBOARDING_TEXT);
      return;
    }
    // returning user → fall through to DB open + post-DB HOME render.
  }

  // engram catchup [--days N] [--json] — interactive or flag-driven backfill
  // window planner. Runs BEFORE DB open; no DB needed.
  if (first === "catchup") {
    requireFlags(flags, ["days", "json"]);
    if (maybeShowHelp(flags, "catchup")) return;
    const { runCatchup } = await import("./commands/catchup");
    let daysArg: number | undefined;
    if (flags.days !== undefined) {
      // Trim before validation so the flag matches the interactive prompt's
      // contract: " 30 ", "\t30\n" all accepted; "abc", "1.5", "30days" all
      // rejected. The interactive promptDays() already trim-then-regex'es —
      // keeping both paths consistent prevents user surprise across
      // `engram catchup --days "$VAR"` (where $VAR may have stray whitespace).
      const raw = String(flags.days).trim();
      // Strict numeric validation BEFORE parseInt — parseInt("1.5", 10) → 1
      // and parseInt("30days", 10) → 30, both of which would silently corrupt
      // the catchup window.
      if (!/^\d+$/.test(raw)) {
        fail(
          "INVALID_DAYS",
          `--days must be a whole number, got: ${String(flags.days)}`,
          2,
        );
      }
      daysArg = parseInt(raw, 10);
    }
    await runCatchup({
      days: daysArg,
      json: Boolean(flags.json),
    });
    return;
  }

  // engram doctor [--json] — status probe. Runs BEFORE DB open so a clean
  // machine where the engram DB doesn't exist still gets a sensible readout;
  // runDoctor() opens its own DB handle internally.
  if (first === "doctor") {
    requireFlags(flags, ["json"]);
    if (maybeShowHelp(flags, "doctor")) return;
    const { runDoctor } = await import("./commands/doctor");
    try {
      runDoctor({ json: Boolean(flags.json) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      fail("DOCTOR_FAILED", `doctor failed: ${msg}`, 1);
    }
    return;
  }

  // engram set <key> <value> — write one allow-listed config field. Config-only
  // (no DB needed) so it runs pre-DB-open. The allowlist is the SAFE, agent-
  // settable surface; everything else (secrets, filter rules, source wiring) is
  // off-limits here and rejected loudly. Numeric keys are coerced + NaN-checked.
  if (first === "set") {
    requireFlags(flags, []);
    if (maybeShowHelp(flags, "set")) return;
    // accepted key → {path: dotted config path, numeric}. The canonical six the
    // task locks plus a few ergonomic short aliases (so `set timezone …` works).
    const SET_KEYS: Record<string, { path: string; numeric?: boolean }> = {
      "user.timezone": { path: "user.timezone" },
      timezone: { path: "user.timezone" },
      "user.primary.name": { path: "user.primary.name" },
      name: { path: "user.primary.name" },
      "daemon.catchup_days": { path: "daemon.catchup_days", numeric: true },
      catchup_days: { path: "daemon.catchup_days", numeric: true },
      model: { path: "model" },
      read_budget: { path: "read_budget", numeric: true },
      injection_budget: { path: "injection_budget", numeric: true },
    };
    const ALLOWED_DISPLAY = "user.timezone, user.primary.name, daemon.catchup_days, model, read_budget, injection_budget";
    const key = positional[1];
    const rawValue = positional.slice(2).join(" ");
    if (!key || rawValue === "") {
      fail("USAGE", `usage: engram set <key> <value>\nallowed keys: ${ALLOWED_DISPLAY}`);
    }
    const spec = SET_KEYS[key];
    if (!spec) {
      fail("UNKNOWN_KEY", `cannot set "${key}". allowed keys: ${ALLOWED_DISPLAY}`);
    }
    let value: string | number = rawValue;
    if (spec.numeric) {
      const n = parseInt(rawValue, 10);
      if (!Number.isFinite(n) || !/^-?\d+$/.test(rawValue.trim())) {
        fail("INVALID_VALUE", `${key} must be a whole number, got: ${rawValue}`);
      }
      value = n;
    }
    if (spec.path === "model") {
      // The production model is locked . We DON'T
      // block the write — the user is the authority — but we warn loudly so an
      // agent never swaps it silently.
      console.error(
        `warning: the narration model is tuned for ${DEFAULT_CONFIG.model}; overriding it is unsupported and may break narration.`,
      );
    }
    const { updateConfig } = await import("../config");
    await updateConfig(spec.path, value);
    console.log(`✓ set ${spec.path} = ${value}`);
    return;
  }

  // engram review                       → list noisy chats (drift) BY NAME + the
  //                                        AskUserQuestion directive
  // engram review <source> "<name>" yes|no → apply one decision by name
  //
  // Name-keyed spam triage — the agent-facing wrapper over the filter-decide
  // machinery. The name is the handle
  // end-to-end (user picks it → agent passes it → engram resolves it). Runs its
  // own DB handle (listing reads pending candidates; the apply path delegates to
  // runFilterDecide, which opens its own).
  if (first === "review") {
    requireFlags(flags, []);
    if (maybeShowHelp(flags, "review")) return;
    const source = positional[1];
    const name = positional[2];
    const decision = positional[3];

    // Apply form: engram review gmail "<name>" <yes|no>
    if (source) {
      if (source !== "gmail") {
        fail("USAGE", `usage: engram review gmail "<name>" <yes|no>`);
      }
      if (!name || (decision !== "yes" && decision !== "no")) {
        fail("USAGE", `usage: engram review ${source} "<name>" <yes|no>`);
      }
      const { runFilterDecide } = await import("./commands/filter-decide");
      const result = await runFilterDecide({ source, key: name, decision });
      if (JSON_MODE || flags.json) {
        console.log(JSON.stringify({ ok: true, data: result }, null, 2));
      }
      return;
    }

    // List form: enumerate drift candidates by display NAME + a
    // one-line directive telling the agent to ask via AskUserQuestion and apply
    // by name with `engram review <source> "<name>" yes|no`.
    const reviewDb = openDb(defaultDbPath());
    try {
      const { listPendingCandidates } = await import("./commands/pending-review");
      const candidates = listPendingCandidates(reviewDb, nowSeconds());
      if (candidates.length === 0) {
        console.log(`No chats to review — nothing noisy you've ignored.`);
        return;
      }
      const out: string[] = [];
      const total = candidates.length;
      out.push(
        `${total} noisy chat${total === 1 ? "" : "s"} you've received from but never engaged with:`,
        "",
      );
      for (const c of candidates) {
        const subj =
          c.sample_subject
            ? ` — e.g. "${c.sample_subject.slice(0, 40)}"`
            : "";
        out.push(`  • "${c.display}" (email sender) — ${c.received_count} received, never replied${subj}`);
      }
      out.push(
        "",
        `Put these to the user with AskUserQuestion (the names above as options). Then apply each decision BY NAME:`,
        `  hide it:  engram review gmail "<name>" yes`,
        `  keep it:  engram review gmail "<name>" no`,
        `Use the name exactly as shown; engram resolves it. Never show the user a raw ID.`,
      );
      console.log(redact(out.join("\n")));
    } finally {
      reviewDb.close?.();
    }
    return;
  }

  if (first === "scan") {
    requireFlags(flags, ["json", "days"]);
    if (maybeShowHelp(flags, "scan")) return;
    const source = positional[1];
    if (!source) {
      process.stderr.write("Usage: engram scan gmail [--days N]\n");
      process.exit(1);
    }
    const { runScan } = await import("./commands/scan");
    await runScan({
      source,
      json: Boolean(flags.json),
      days: typeof flags.days === "string" ? Number(flags.days) : undefined,
    });
    return;
  }

  if (first === "review-filters") {
    requireFlags(flags, ["json"]);
    if (maybeShowHelp(flags, "review-filters")) return;
    const source = positional[1];
    if (!source) {
      process.stderr.write("Usage: engram review-filters gmail\n");
      process.exit(1);
    }
    const { runReviewFilters } = await import("./commands/review-filters");
    await runReviewFilters({ source, json: Boolean(flags.json) });
    return;
  }

  // engram connect <source> [flags] / engram disconnect <source>
  // Setup verbs that wire per-source adapters. Runs with its own DB handle.
  if (first === "connect" || first === "disconnect") {
    if (maybeShowHelp(flags, first)) return;
    const source = positional[1];
    const { connectorMap } = await import("../connectors");
    const { SOURCE_NAMES } = await import("../connectors/types");
    type KnownSource = (typeof SOURCE_NAMES)[number];
    const KNOWN_SOURCES = Object.keys(connectorMap);
    if (!source) {
      fail(
        "MISSING_SOURCE",
        `engram ${first} <source> — missing source name. known: ${KNOWN_SOURCES.join(", ")}`,
        2,
      );
    }
    if (!KNOWN_SOURCES.includes(source as string)) {
      fail(
        "UNKNOWN_SOURCE",
        `unknown source: ${source}. known: ${KNOWN_SOURCES.join(", ")}`,
        2,
      );
    }
    const { runConnect, runDisconnect } = await import("./commands/connect");
    // Pass through per-source flags so connectors can read e.g. --discover,
    // --roots=a,b,c, --settings-fallback.
    const connectFlags: Record<string, unknown> = { ...flags };
    delete connectFlags.json;
    const db = openDb(defaultDbPath());
    const cfg = loadConfig();
    const result = first === "connect"
      ? await runConnect({
          source: source as KnownSource,
          home: homedir(),
          db,
          cfg,
          flags: connectFlags,
        })
      : await runDisconnect({
          source: source as KnownSource,
          home: homedir(),
          db,
          cfg,
          flags: connectFlags,
        });
    db.close?.();
    if (JSON_MODE || flags.json) {
      console.log(JSON.stringify({ ok: result.ok, data: result }, null, 2));
    } else {
      console.log(result.message);
      for (const a of result.actions) console.log(`  ${a}`);
      if (result.error) console.error(result.error);
    }
    process.exit(result.ok ? 0 : 2);
  }

  // engram serve — local HTTP transport for the web UI. Long-lived; owns its
  // own DB handle.
  if (first === "serve") {
    if (flags.help || flags.h) {
      console.log(`engram serve — run the engram HTTP server for the web UI

Usage:
  engram serve [--host 127.0.0.1] [--port 4747] [--web-dir ./web/dist]

Routes:
  GET  /api/verbs           list all verbs
  GET  /api/<verb>?...      run a read verb (query-string args)
  POST /api/<verb>          run any verb (JSON body args)
  GET  /events              SSE — heartbeat + (future) daemon events
  GET  /                    web UI (served from --web-dir if present)

There is no login, so the server accepts only a loopback --host.
`);
      return;
    }
    requireFlags(flags, ["host", "port", "web-dir"]);
    const { runServe } = await import("./commands/serve");
    const opts: { host?: string; port?: number; webDir?: string } = {};
    if (typeof flags.host === "string") opts.host = flags.host;
    if (typeof flags.port === "string") opts.port = Number(flags.port);
    if (typeof flags["web-dir"] === "string") opts.webDir = flags["web-dir"];
    await runServe(opts);
    return;
  }

  let db: any;
  try {
    db = openDb(defaultDbPath());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    fail("DB_OPEN_FAILED", `cannot open db: ${msg}`, 2);
  }

  // Single chokepoint: every agent-facing retrieve verb's TEXT output goes through
  // this helper which masks the user's own phone number.
  // renderTreeView/renderSearch/renderFind/renderNoteView already call redact
  // internally — those surfaces route through their own renderers, not emit.
  const emit = (text: string) => console.log(redact(text));

  maybeLogAgentRead(db, first ?? "", positional.slice(1), getCliSessionId());

  try {
    // Date-coord read view (29.5.2026 / 29.5.2026.2.3 / W.<any date>). Existing
    // tokens (today, D-…, W-…) return null from parseTreeCoord and fall through.
    if (first && parseTreeCoord(first)) {
      // Coord reads take only the budget positional — no flags. Reject unknown
      // ones loudly (--help still permitted) so a typo doesn't silently no-op.
      requireFlags(flags, []);
      if (maybeShowHelp(flags)) return;
      console.log(renderTreeViewWithFallback(db, first, parseBudget(positional[1]) ?? cfgReadBudget()));
      return;
    }

    // note view: <home>.n<k> → open a connecting note (insight + connected trees).
    if (first && isNoteCoord(first)) {
      const note = resolveNoteCoord(db, first);
      if (!note) { fail("NO_NOTE", `no note at ${first}`); }
      console.log(renderNoteView(db, note));
      return;
    }

    // today / yesterday aliases → the new date-coord view. Take only the budget
    // positional; reject unknown flags (--help shows help, not the day).
    if (first === "today" || first === "yesterday") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags)) return;
      const ts = first === "yesterday" ? nowSeconds() - 86400 : nowSeconds();
      console.log(renderTreeViewWithFallback(db, dateCoordOfTs(ts), parseBudget(positional[1]) ?? cfgReadBudget()));
      return;
    }

    // engram note "<text>" [addr …]   — a LIGHTWEIGHT connecting note.
    //
    // The note's TEXT comes first (a quoted phrase); any TRAILING positional
    // args that parseTreeCoord recognizes (dotted date-coords or D-/W-/S-) are
    // edge addresses — the things this note links together. With NO addresses,
    // the note auto-links to whatever the agent just READ (getLastReadContext).
    //
    // Notes are cross-links, NOT a re-narration trigger: we do NOT markDirtyUp
    // (that costs an LLM pass). They surface on future reads via the 📝/notesAt
    // machinery and are FINDABLE via the FTS index insertNote populates.
    //
    // The 7 typed verbs (decision/observation/…) still set their own note_type
    // through the handleNote shortcut below; a bare `note` defaults to "note".
    if (first === "note") {
      const rest = positional.slice(1);

      // Trailing edge addresses: peel coord-shaped tokens off the END (the
      // OLD branch took them FIRST — this is text-first). Stop at the first
      // non-coord token scanning right-to-left so a coord that legitimately
      // appears inside the note text isn't mistaken for an edge.
      const edgeCoords: string[] = [];
      let end = rest.length;
      while (end > 0 && parseTreeCoord(rest[end - 1]!)) { edgeCoords.unshift(rest[end - 1]!); end--; }
      const text = rest.slice(0, end).join(" ").trim();
      if (!text) { fail("USAGE", `engram note "<text>" [addr …]`); }

      // Resolve each address → its STABLE lego coord. Cluster (session) coords
      // are content-addressed — they change when the cluster's atom set changes —
      // so re-anchor a session edge to its STABLE day coord (the existing
      // stability pattern; atom/day/week coords are already stable). lcaOf over
      // these never yields a session coord, so the note's home stays valid too.
      const legoEdges: string[] = [];
      for (const ec of edgeCoords) {
        const r = lookupTreeCoord(db, ec);
        if (r) legoEdges.push(r.node.grain === "session" ? serializeCoord("day", r.node.start_ts) : r.node.coord);
      }

      // No addresses given → auto-link to the current FOCUS: the lego the agent
      // most recently read. Use its source_coord as the single edge.
      if (legoEdges.length === 0) {
        const focus = getLastReadContext(db, getCliSessionId());
        if (focus.source_coord) legoEdges.push(focus.source_coord);
      }

      // Home = LCA of the edges; single edge → that coord; nothing → "" (the
      // note is still written, unanchored, with a one-line warning).
      const lca = legoEdges.length ? (lcaOf(db, legoEdges) ?? "") : "";
      insertNote(db, { ts: nowSeconds(), note_type: "note", text, lca_coord: lca, edges: legoEdges, author: "agent" });

      if (legoEdges.length === 0) {
        emit(`✓ noted (unanchored — nothing recently read to link to)`);
      } else {
        const labels = legoEdges.map((c) => legoToDateCoord(db, c) ?? legoCoordToDate(c) ?? c);
        emit(`✓ noted — linked to ${labels.join(", ")}`);
      }
      return;
    }
    if (!first) {
      // Bare `engram` for a RETURNING user (sentinel present) → the session-start
      // INJECTION: HEADER (freshness + doorways + optional pending-review) + the
      // today tree (fallback-to-nearest). The fresh-machine ONBOARDING arm returns
      // pre-DB; this arm is reached by falling through that early branch once the
      // DB is open. The header always carries the affordances so an unnarrated
      // "today" still orients the agent.
      requireFlags(flags, []);
      if (maybeShowHelp(flags)) return;
      console.log(buildInjection(db));
      return;
    }

    // ---- explicit commands ----

    // engram ingest [file...]     reads JSONL from stdin OR given files; one Event per line.
    // Idempotent via natural_id UNIQUE constraint — re-piping same data is a no-op.
    if (first === "ingest") {
      if (maybeShowHelp(flags)) return;
      const files = positional.slice(1);
      let src: AsyncIterable<string>;
      if (files.length === 0) {
        src = readLinesFromStdin();
      } else {
        src = linesFromFiles(files);
      }
      // Parse lines outside the transaction: bun:sqlite transactions are
      // synchronous (no await inside) and stdin/file reads are async. Buffer
      // valid events, then commit in a single BEGIN/COMMIT so the cascade
      // UPDATEs amortize into one write.
      const pending: Event[] = [];
      let invalid = 0;
      for await (const line of src) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev: Event;
        try {
          ev = JSON.parse(trimmed) as Event;
        } catch {
          invalid++;
          continue;
        }
        if (!ev.ts || !ev.source || !ev.type) {
          invalid++;
          continue;
        }
        if (!Array.isArray(ev.subjects)) ev.subjects = [];
        if (!ev.payload) ev.payload = {};
        pending.push(ev);
      }
      const { inserted, skipped } = db.transaction(() => {
        let ins = 0;
        let skp = 0;
        for (const ev of pending) {
          const r = insertEvent(db, ev);
          if (r.inserted) ins++;
          else skp++;
        }
        return { inserted: ins, skipped: skp };
      }).immediate();
      if (JSON_MODE) ok({ inserted, skipped, invalid }, undefined, { files });
      else console.log(`ingested ${inserted} new events · ${skipped} duplicates · ${invalid} invalid lines`);
      return;
    }

    // engram narrate [sessions days weeks]   run the narration pipeline
    // over whatever events are in the DB. Safe to call repeatedly.
    if (first === "narrate") {
      if (maybeShowHelp(flags)) return;
      const sessions = positional[1] ?? "30";
      const days = positional[2] ?? "12";
      const weeks = positional[3] ?? "3";
      const replayPath = process.env.ENGRAM_DIST
        ? join(process.env.ENGRAM_DIST, "replay.js")
        : join(import.meta.dir, "..", "..", "scripts", "replay.ts");
      const model = process.env.ENGRAM_MODEL ?? loadConfig().model;
      console.error(`engram narrate: sessions=${sessions} days=${days} weeks=${weeks}`);
      const proc = spawn(["bun", replayPath, sessions, days, weeks, "--from-db"], {
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, ENGRAM_MODEL: model },
      });
      const code = await proc.exited;
      if (code !== 0) fail("NARRATE_FAILED", `narrate pipeline exited with code ${code}`, 2);
      return;
    }

    // engram init    write config with sensible defaults
    if (first === "init") {
      if (maybeShowHelp(flags)) return;
      const path = configPath();
      if (existsSync(path) && !flags.force) {
        fail("CONFIG_EXISTS", `config already at ${path}. To check setup status, run \`engram doctor\`. To re-init from scratch, pass --force.`);
      }
      // non-interactive for now: write defaults, print where to edit
      saveConfig(DEFAULT_CONFIG);
      const msg = `wrote config → ${path}\nedit it to set your email(s), projects dir, timezone, and model.`;
      if (JSON_MODE) ok({ path, config: DEFAULT_CONFIG }, msg);
      else console.log(msg);
      return;
    }

    // engram config    print current config
    if (first === "config") {
      if (maybeShowHelp(flags)) return;
      const r = handleConfig();
      if (JSON_MODE) ok(r.data, undefined, r.meta);
      else console.log(r.prettyStr ?? "");
      return;
    }

    // engram daemon [--catchup N] [--interval N]    start the polling daemon
    //
    // Delegates to scripts/daemon.ts by spawning it as a subprocess with
    // inherited stdio. Tests exercise the daemon module directly via
    // `runDaemon()` import — this CLI branch is a thin shell for humans.
    if (first === "daemon") {
      if (flags.help || flags.h) {
        console.log(`engram daemon — ingest + narrate in a poll loop

Usage:
  bun scripts/daemon.ts [--catchup <days>] [--full] [--interval <seconds>]
  engram daemon [--catchup <days>] [--full] [--interval <seconds>]
  engram daemon stop

Flags:
  --catchup <N>    Run catchup simulation for N days before entering live mode
  --full           With --catchup: full-redo rebuild — re-fetch the whole window (watermark
                   bypass), snapshot the DB, then wipe + re-narrate that window from scratch
  --interval <N>   Poll interval in seconds (default: 300)
  --help           Print this help`);
        process.exit(0);
      }
      if (positional[1] === "stop") {
        const { stopDaemon } = await import("../daemon-lock");
        const { stopped, message } = await stopDaemon();
        if (!stopped) fail("DAEMON_STOP_FAILED", message, 2);
        console.log(message);
        return;
      }
      if (positional[1]) fail("UNKNOWN_TOKEN", `unknown daemon command: ${positional[1]}. try: engram daemon --help`);
      const daemonPath = process.env.ENGRAM_DIST
        ? join(process.env.ENGRAM_DIST, "daemon.js")
        : join(import.meta.dir, "..", "..", "scripts", "daemon.ts");
      const rest: string[] = [];
      for (const [k, v] of Object.entries(flags)) {
        rest.push(`--${k}`);
        if (typeof v === "string") rest.push(v);
      }
      const proc = spawn(["bun", daemonPath, ...rest], {
        stdout: "inherit",
        stderr: "inherit",
      });
      // Pass signals on, so that stopping this wrapper never leaves the daemon behind.
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => proc.kill(signal));
      const code = await proc.exited;
      if (proc.signalCode === "SIGTERM" || proc.signalCode === "SIGINT" || code === 143 || code === 130) return;
      if (code !== 0) fail("DAEMON_FAILED", `daemon exited with code ${code}`, 2);
      return;
    }

    // engram adapter <name> [args...]    run an adapter and forward stdout
    if (first === "adapter") {
      if (maybeShowHelp(flags)) return;
      const name = positional[1];
      if (!name) fail("MISSING_ARG", "usage: engram adapter <claude|git|gmail> [--since YYYY-MM-DD]");
      const connector = connectorMap[name];
      const relPath = connector?.adapterPath;
      if (!relPath) fail("NO_ADAPTER", `no adapter: ${name}`);
      const adapterPath = process.env.ENGRAM_DIST
        ? join(process.env.ENGRAM_DIST, `adapter-${name}.js`)
        : join(import.meta.dir, "..", "..", relPath);
      if (!existsSync(adapterPath)) fail("NO_ADAPTER", `no adapter: ${name}`);
      const rest = positional.slice(2);
      // pass through any --flags too
      for (const [k, v] of Object.entries(flags)) {
        rest.push(`--${k}`);
        if (typeof v === "string") rest.push(v);
      }
      const proc = spawn(["bun", adapterPath, ...rest], {
        stdout: "inherit",
        stderr: "inherit",
      });
      const code = await proc.exited;
      if (code !== 0) fail("ADAPTER_FAILED", `adapter ${name} exited with code ${code}`, 2);
      return;
    }

    // ---- sub-verb shortcuts: engram decision|observation|alias|correction|project|relationship|report "text" ----
    //
    // Both branches delegate to handleNote (src/verbs/handlers.ts), which
    // wraps the shared writeNote helper (src/verbs/write-helpers.ts) and
    // builds the COMPOSE workspace. Identical content+kind+refs writes
    // dedupe via content-hashed natural_id.

    if (first && (NOTE_TYPES as readonly string[]).includes(first)) {
      requireFlags(flags, ["ref"]);
      if (maybeShowHelp(flags)) return;
      const text = positional.slice(1).join(" ").trim();
      if (!text) fail("MISSING_ARG", `usage: engram ${first} "<text>"`);
      const explicitRefs = typeof flags.ref === "string"
        ? flags.ref.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      try {
        const r = handleNote(db, getCliSessionId(), {
          type: first,
          text,
          refs: explicitRefs,
          autoRef: explicitRefs.length === 0,
        });
        if (r._result.refs.length === 0 && !JSON_MODE) {
          console.error("warning: no refs attached — nothing was captured from recent reads");
        }
        emitWorkspace(r.workspace);
        return;
      } catch (e) {
        if (e instanceof HandlerError) fail(e.code, e.message, e.exitCode);
        throw e;
      }
    }

    if (first === "dirty") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "dirty")) return;
      const r = handleDirty(db);
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
      emit(prettyDirtyLegos(r.data ?? [], nowSeconds()));
      return;
    }

    // `snapshot` bypasses the ok()/JSON_MODE envelope. Claude Code hooks
    // capture stdout and inject it as context, so the default output is
    // plain text even when piped. Structured consumers pass --json; the
    // hook passes --hook-json to get a hookSpecificOutput envelope.
    if (first === "snapshot") {
      requireFlags(flags, ["json", "hook-json", "max-tokens"]);
      if (maybeShowHelp(flags, "snapshot")) return;
      const maxTokens = flags["max-tokens"]
        ? parseInt(String(flags["max-tokens"]), 10)
        : 2000;
      const snapArgs: { mode: "text" | "hook-json" | "json"; maxTokens: number; hookEventName?: string } = {
        mode: flags["hook-json"] ? "hook-json" : flags.json ? "json" : "text",
        maxTokens,
      };
      // For --hook-json, Claude Code pipes a JSON payload on stdin with
      // hook_event_name. Read it here (transport concern, not handler concern)
      // and pass through. Fall back to "SessionStart" on bad / missing stdin.
      if (snapArgs.mode === "hook-json") {
        let hookEventName = "SessionStart";
        if (!process.stdin.isTTY) {
          try {
            const raw = readFileSync(0, "utf8");
            if (raw.trim()) {
              const payload = JSON.parse(raw) as { hook_event_name?: string };
              if (payload.hook_event_name) hookEventName = payload.hook_event_name;
            }
          } catch {
            /* stdin not readable / not JSON — keep default */
          }
        }
        snapArgs.hookEventName = hookEventName;
      }
      // The injection — HEADER (freshness + doorways + optional pending-review) +
      // the today tree (fallback-to-nearest). Same artifact the session-start hook
      // injects. The text path renders it directly; --hook-json wraps it in the
      // hook envelope; --json keeps the structured SnapshotData escape hatch. All
      // three are produced by handleSnapshot now (text → buildInjection).
      if (snapArgs.mode === "text") {
        console.log(buildInjection(db));
        return;
      }
      const r = handleSnapshot(db, snapArgs);
      console.log(r._rendered);
      return;
    }

    if (first === "status") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "status")) return;
      const r = handleStatus(db);
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
      emit(r._lines.join("\n"));
      return;
    }

    // engram system — the single control-panel readout: daemon liveness +
    // watermarks + per-connector state + secret-masked config. renderSystem
    // already masks secrets (ical_url/phone → "set ✓"); emit()
    // routes it through redact().
    if (first === "system") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "system")) return;
      emit(renderSystem(db));
      return;
    }

    if (first === "search") {
      requireFlags(flags, ["grain", "limit", "scope"]);
      if (maybeShowHelp(flags, "search")) return;
      const query = positional.slice(1).join(" ");
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped). The
      // unified search view locates each keyword hit in the tree by date-coord
      // + breadcrumb + snippet; drilling any coord gives the full tree view.
      const limit = flags.limit ? parseInt(String(flags.limit), 10) : undefined;
      console.log(limit !== undefined ? renderSearch(db, query, limit) : renderSearch(db, query));
      return;
    }

    if (first === "find") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "find")) return;
      // find takes the query plus OPTIONAL trailing positionals (mirrors `engram <coord> [budget]`): an
      // `in <filter>` source/grain restriction (mail/notes/chat/atoms/days), a time WINDOW (a date `1.2.2025`,
      // a week `W.1.2.2025`, or a range `1.2.2025..28.2.2025`), and/or an integer limit. The `in <filter>` is
      // pulled FIRST, then the limit (trailing pure int), then the window (trailing date); whatever remains is
      // the query (each pop needs a query word to survive). JIDs already redacted; no filter flags.
      const { renderFindOrHeat, parseFindArgs } = await import("./commands/find");
      const { query, limit, windowTok, filter } = parseFindArgs(positional.slice(1), (t) => !!parseWindow(t));
      let window: { start: number; end: number; label?: string } | undefined;
      if (windowTok) { const w = parseWindow(windowTok); if (w) window = { ...w, label: windowTok }; }
      if (!query.trim()) fail("MISSING_ARG", `usage: engram find "<query>" [in <mail|notes|chat|atoms|days>] [<date>|<start>..<end>] [limit]`);
      // renderFindOrHeat routes through the heatfind heatmap when the vector index exists + Ollama is up, else
      // the keyword floor (renderFind). A window (when present) restricts both paths to that date range; an
      // `in <filter>` restricts both to that source/grain.
      console.log(await renderFindOrHeat(db, query, limit, undefined, window, filter));
      return;
    }

    if (first === "map") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "map")) return;
      // `engram map "<topic>" [window] [budget]` — the topic's heat on the tree. No window:
      // the whole span as hot weeks (month strip + narrated headlines + hottest day/atom +
      // LATEST tail). With a window (month `8.2024` · week `W.18.8.2024` · day `18.8.2024`):
      // the SAME tree view that address always serves, heat-steered — hot subtrees expand
      // first, hottest atoms inline their ▣ records, and THE STORY CONTINUES tail carries
      // the after-window terminus. find locates a needle; map tells the thread's story.
      // Requires the meaning index (same gate as heatfind); degrades to a pointer at find.
      const mapRest = positional.slice(1);
      const { parseMapWindow } = await import("../heatfind/map");
      let mapBudget: number | undefined;
      let mapWin: import("../heatfind/map").MapWindowSpec | null = null;
      // Peel window/budget positionals off the tail (either order). Window parse WINS over
      // budget parse — a month like `8.2024` is also a valid decimal, and parseBudget reading
      // it as 8 tokens starved the map to zero weeks (caught on the first self-test probe).
      for (let i = 0; i < 2 && mapRest.length >= 2; i++) {
        const cand = mapRest[mapRest.length - 1]!;
        const w: import("../heatfind/map").MapWindowSpec | null = mapWin ? null : parseMapWindow(cand);
        if (w) { mapWin = w; mapRest.pop(); continue; }
        if (/^(W\.)?\d{1,2}\.\d{1,2}\.\d{4}\./.test(cand)) {
          emit(`map windows are a month (8.2024), a week (W.18.8.2024), or a day (18.8.2024) — for a sub-day address just read it: ${cand} 30k`);
          return;
        }
        const b = !mapBudget ? parseBudget(cand) : undefined;
        if (b) { mapBudget = b; mapRest.pop(); continue; }
        break;
      }
      const query = mapRest.join(" ").trim();
      if (!query) fail("MISSING_ARG", `usage: engram map "<topic>" [month|week|day] [budget]`);
      const { heatfindIndexed } = await import("../heatfind/query");
      const { ollamaReachable } = await import("../heatfind/embed");
      try {
        if (heatfindIndexed(db) && (await ollamaReachable())) {
          const { renderMap, renderMapWindow } = await import("../heatfind/map");
          if (mapWin) console.log(await renderMapWindow(db, query, mapWin, mapBudget ? { budget: mapBudget } : {})); // pre-redacts
          else console.log(await renderMap(db, query, mapBudget ? { budget: mapBudget } : {})); // pre-redacts
          return;
        }
      } catch {
        // fall through to the pointer — map must never be worse than telling the agent to find
      }
      emit(`map is unavailable on this memory (no meaning index) — use find "${query}" instead.`);
      return;
    }

    if (first === "last") {
      requireFlags(flags, []);
      if (maybeShowHelp(flags, "last")) return;
      // `engram last "<topic>"` — the thread's terminal state: newest strong records,
      // date-descending. The cheap companion to map: statuses ship from here.
      const query = positional.slice(1).join(" ").trim();
      if (!query) fail("MISSING_ARG", `usage: engram last "<topic>"`);
      const { heatfindIndexed, renderLast } = await import("../heatfind/query");
      const { ollamaReachable } = await import("../heatfind/embed");
      try {
        if (heatfindIndexed(db) && (await ollamaReachable())) {
          console.log(await renderLast(db, query)); // pre-redacts, like find/map
          return;
        }
      } catch {
        // degrade to the pointer — last must never be worse than telling the agent to find
      }
      emit(`last is unavailable on this memory (no meaning index) — use find "${query}" instead (its results are newest-first).`);
      return;
    }

    if (first === "subject") {
      requireFlags(flags, ["kind", "grain", "limit"]);
      if (maybeShowHelp(flags, "subject")) return;
      const raw = positional[1] ?? "";
      // Accept `kind:id` form (what `engram subjects` displays) OR bare id + --kind flag.
      let sid = raw;
      let kindFromToken: string | undefined;
      const m = raw.match(/^([a-z]+):(.+)$/);
      if (m) {
        kindFromToken = m[1]!;
        sid = m[2]!;
      }
      const subjectArgs: { subjectId: string; kind?: string; grain?: string; limit?: number } = { subjectId: sid };
      const kindResolved = flags.kind ? String(flags.kind) : kindFromToken;
      if (kindResolved) subjectArgs.kind = kindResolved;
      if (flags.grain) subjectArgs.grain = String(flags.grain);
      if (flags.limit) subjectArgs.limit = parseInt(String(flags.limit), 10);
      try {
        const r = handleSubject(db, subjectArgs);
        // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
        emit(prettyLegoList(r._legos, { title: `legos touching ${kindResolved ? `${kindResolved}:${sid}` : sid}` }));
        return;
      } catch (e) {
        if (e instanceof HandlerError) fail(e.code, e.message, e.exitCode);
        throw e;
      }
    }

    if (first === "subjects") {
      requireFlags(flags, ["kind", "search", "limit"]);
      if (maybeShowHelp(flags)) return;
      const opts: { kind?: string; search?: string; limit?: number } = {};
      if (flags.limit) opts.limit = parseInt(String(flags.limit), 10);
      if (flags.kind) opts.kind = String(flags.kind);
      if (flags.search) opts.search = String(flags.search);
      const r = handleSubjects(db, opts);
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
      emit(prettySubjects(r.data ?? []));
      return;
    }

    if (first === "prev" || first === "next") {
      requireFlags(flags, ["from"]);
      if (maybeShowHelp(flags)) return;
      const pnArgs: { direction: "prev" | "next"; fromCoord?: string } = { direction: first };
      if (flags.from) pnArgs.fromCoord = String(flags.from);
      try {
        const r = handlePrevNext(db, pnArgs);
        renderLegoLegacy(r._legoData, flags, db, r._meta);
        return;
      } catch (e) {
        if (e instanceof HandlerError) fail(e.code, e.message, e.exitCode);
        throw e;
      }
    }

    if (first === "raw" || first === "events") {
      requireFlags(flags, ["limit", "source", "type", "subject", "since", "until", "asc", "compact"]);
      if (maybeShowHelp(flags, "raw")) return;
      const rawArgs: {
        limit?: number; source?: string; type?: string; subject?: string;
        since?: number; until?: number; asc?: boolean; compact?: boolean;
      } = {};
      if (flags.limit) rawArgs.limit = parseInt(String(flags.limit), 10);
      if (flags.source) rawArgs.source = String(flags.source);
      if (flags.type) rawArgs.type = String(flags.type);
      if (flags.subject) rawArgs.subject = String(flags.subject);
      if (flags.since) rawArgs.since = parseInt(String(flags.since), 10);
      if (flags.until) rawArgs.until = parseInt(String(flags.until), 10);
      if (flags.asc) rawArgs.asc = true;
      if (flags.compact) rawArgs.compact = true;
      const r = handleRaw(db, rawArgs, deriveRawSummary);
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped). --compact
      // still prints the trimmed {id, ts, source, type, summary} rows, pretty-JSON
      // for legibility (the agent reads it; not a machine envelope).
      if (rawArgs.compact) emit(JSON.stringify(r.data, null, 2));
      else emit(prettyRawEvents(r._rows));
      return;
    }

    if (first === "list") {
      requireFlags(flags, ["limit"]);
      if (maybeShowHelp(flags, "list")) return;
      const grain = (positional[1] ?? "day") as Lego["grain"];
      const limit = flags.limit ? parseInt(String(flags.limit), 10) : 20;
      const r = handleList(db, { grain, limit });
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
      emit(prettyLegoList(r._legos, { title: `latest ${limit} ${grain} legos` }));
      return;
    }

    if (first === "stats") {
      if (maybeShowHelp(flags)) return;
      const r = handleStats(db);
      // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
      emit(r.prettyStr ?? "");
      return;
    }

    if (first === "coverage") {
      requireFlags(flags, ["range"]);
      if (maybeShowHelp(flags, "coverage")) return;
      const covArgs: { range?: string } = {};
      if (flags.range) covArgs.range = String(flags.range);
      try {
        const r = handleCoverage(db, covArgs);
        // Agent retrieve verb → TEXT only (the JSON envelope is dropped).
        if (covArgs.range) emit(prettyCoverageMatrix(r.data as Record<string, Record<string, number>>));
        else {
          // Pretty path uses raw cov (no ISO times) for the existing renderer.
          // The handler stashed it in meta._raw for re-use.
          const rawCov = (r.meta?._raw ?? {}) as Record<string, { min_ts: number; max_ts: number; count: number }>;
          emit(prettyCoverage(rawCov));
        }
        return;
      } catch (e) {
        if (e instanceof HandlerError) fail(e.code, e.message, e.exitCode);
        throw e;
      }
    }

    if (first === "skill") {
      if (maybeShowHelp(flags)) return;
      const r = handleSkill(db);
      emitWorkspace(r.workspace);
      return;
    }

    if (first === "help" || first === "--help" || first === "-h") {
      console.log(SKILL_TEXT);
      console.log("\n" + "=".repeat(78) + "\n");
      console.log(HELP_TEXT);
      return;
    }

    // ---- range dispatch (START..END) ----
    if (first && first.includes("..")) {
      requireFlags(flags, []);
      if (maybeShowHelp(flags)) return;
      const [aTok, bTok] = first.split("..");
      try {
        const r = handleRange(db, { startToken: aTok ?? "", endToken: bTok ?? "" });
        emitWorkspace(r.workspace);
        return;
      } catch (e) {
        if (e instanceof HandlerError) fail(e.code, e.message, e.exitCode);
        throw e;
      }
    }

    // ---- event drill-down dispatch ----
    //
    // Ordering matters: all explicit command branches above (e.g. `events`,
    // `raw`, `list`) claim their tokens first. An unadorned `e...` token that
    // parses as base36 could otherwise hijack `engram events` (rowid 1481356
    // = `events` in base36). Because the sub-verb, legacy `note`, `search`,
    // `subject`, `prev`/`next`, `raw`/`events`, `list`, `stats`, `skill`,
    // `help`, etc. all return above, we only reach here for free-form tokens.

    const eventResult = handleEventDrilldown(db, first);
    if (eventResult) {
      // CLI fills the TTY content_str via prettyEventView; the HTTP server uses
      // content_data directly.
      eventResult.workspace.content_str = prettyEventView(eventResult._view);
      emitWorkspace(eventResult.workspace);
      return;
    }

    // ---- coord / grain-alias dispatch — unified through the tree renderer ----
    //
    // Every remaining read token resolves to ONE lego coord, then to its dotted
    // date-coord, then renders through the unified tree view (with fallback-to-
    // latest). resolveToken handles D-/W-/S-/Nd/Nw/bare-ISO + this-week/last-week/
    // week/day (today/yesterday are intercepted earlier); resolveGrainAlias handles
    // the bare grain words session/sessions → the latest lego of that grain.
    // Budget is the optional positional[1]; there are no read flags anymore
    // (--full/--timeline dropped — the budget shapes depth, the tree IS the
    // chronology). handleCoordRead/renderLegoLegacy stay exported for serve/webui.
    requireFlags(flags, []);
    if (maybeShowHelp(flags)) return;
    const budget = parseBudget(positional[1]) ?? cfgReadBudget();
    const resolved = resolveToken(first);
    if (resolved) {
      // Convert the resolved lego coord → dotted date-coord. D-/W- map directly
      // via legoCoordToDate; a session coord needs the parent-walk (legoToDateCoord)
      // and only if it actually exists in the DB. If neither yields a dotted coord
      // (e.g. an absent session coord), hand renderTreeViewWithFallback the raw
      // coord so its not-found path takes over.
      const dotted =
        legoCoordToDate(resolved.coord) ?? legoToDateCoord(db, resolved.coord) ?? resolved.coord;
      console.log(renderTreeViewWithFallback(db, dotted, budget));
      return;
    }
    const alias = resolveGrainAlias(first);
    if (alias) {
      const latest = getLatestLego(db, alias);
      if (!latest) { fail("NO_LEGOS_FOR_GRAIN", `no ${alias} legos exist. run: engram narrate`); }
      const dotted = legoToDateCoord(db, latest.coord) ?? legoCoordToDate(latest.coord) ?? latest.coord;
      console.log(renderTreeViewWithFallback(db, dotted, budget));
      return;
    }
    // MONTH read: `M.YYYY` (e.g. `4.2025`) → the month's weeks as a budget-driven
    // tree. A month is not a lego (resolveToken can't map it); find-scoping already
    // accepts M.YYYY via parseWindow — this is the matching READ surface.
    const mMonth = first.match(/^(\d{1,2})\.(\d{4})$/);
    if (mMonth) {
      const month = parseInt(mMonth[1]!, 10);
      const year = parseInt(mMonth[2]!, 10);
      if (month >= 1 && month <= 12) {
        console.log(renderMonthView(db, year, month, budget));
        return;
      }
    }
    // YEAR SPINE: `engram 2024 [budget]` — the whole year, one line per day (the
    // query-independent sweep; ORIENT's first move). Density degrades to weeks
    // when the budget can't hold the days.
    const mYear = first.match(/^(\d{4})$/);
    if (mYear) {
      console.log(renderYearSpine(db, parseInt(mYear[1]!, 10), positional[1] ? budget : 8000));
      return;
    }
    // Unknown token. Preserve the legacy --help fallthrough (unrecognized token +
    // --help/-h prints help instead of failing); otherwise fail loudly.
    if (flags.help || flags.h) {
      console.log(SKILL_TEXT);
      console.log("\n" + "=".repeat(78) + "\n");
      console.log(HELP_TEXT);
      return;
    }
    fail("UNKNOWN_TOKEN", `unknown token: ${first}. try: engram help`);
  } finally {
    db?.close?.();
  }
}

// ==== stdin / file helpers for `engram ingest` ====

async function* readLinesFromStdin(): AsyncGenerator<string, void, unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = (Bun.stdin as any).stream().getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
    }
  }
  if (buffer.length > 0) yield buffer;
}

async function* linesFromFiles(files: string[]): AsyncGenerator<string, void, unknown> {
  for (const f of files) {
    const content = readFileSync(f, "utf-8");
    for (const line of content.split("\n")) yield line;
  }
}

// Only as a program: a test that imports DISPATCHED_VERBS must not run a command.
if (import.meta.main) {
  main().catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    fail("UNHANDLED", `unhandled error: ${msg}`, 2);
  });
}
