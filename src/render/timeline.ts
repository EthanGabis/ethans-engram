// Timeline renderer. Turns a list of events into the timeline string
// that the narrator LLM sees. One row per event. Source-agnostic with
// per-source hints for the "detail" column — that's the only per-source
// code in the synthesis layer.
//
// Data-source renderers live in src/connectors/<source>/render.ts and are
// looked up via connectorMap. The two synthetic renderers below (`engram`,
// `agent`) are not data sources — they handle rollup events and agent
// notes — so they live here in a small local map (syntheticRenderers).

import type { Event, UserIdentity } from "../types";
import { fmtLocalHM, getTZ } from "../clock";
import { connectorMap } from "../connectors";
import { trim, clean, ROLLUP_CHARS, resolveJournalKeeper } from "./text-utils";

export interface RenderContext {
  user?: UserIdentity;
}

// Prefix each row with the local wall-clock time as HH:MM (padded to 7 chars
// for column alignment, matching the old "+9h14m"-style delta width). The
// daypart in parentheses still follows; together they give the narrator both
// precise time and a coarse fuzzy bucket. `refTs` is unused now but kept in
// the signature so every renderRow call site stays untouched.
function fmtOffset(ts: number, _refTs: number): string {
  return fmtLocalHM(ts).padEnd(7);
}

// Rollup events (engram-source synthetic *_narrated rows) carry their own
// time-of-day signal in the content; their `ts` is either a calendar boundary
// (day_narrated) or the child's start_ts (tick_narrated / session_narrated)
// which doesn't map cleanly to a daypart. Skip dayparts for these. Real-event rows from the
// engram source (e.g., passive_summary) DO get dayparts — they carry actual
// event times.
const ROLLUP_TYPES = new Set<string>([
  "atom_narrated",       // NEW — atom rollups carry their own time-of-day signal
  "tick_narrated",
  "session_narrated",
  "day_narrated",
  "week_narrated",
  "subject_narrated",
]);

function isRollupRow(e: Event): boolean {
  return e.source === "engram" && ROLLUP_TYPES.has(e.type);
}

// Coarse daypart from absolute ts in the configured TZ. Boundaries are
// half-open [a, b): hour 6:00 sharp is "morning" (not "early morning"),
// hour 11:00 sharp is "midday". The narrator gets this as a deterministic
// fact in the data so it can use natural journal phrasing without
// fabricating a clock time.
function dayPart(ts: number): string | null {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: getTZ(),
    hour: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ts * 1000));
  const hourStr = parts.find((p) => p.type === "hour")?.value;
  if (hourStr === undefined) return null;
  const hour = parseInt(hourStr, 10);
  if (Number.isNaN(hour)) return null;
  if (hour >= 4 && hour < 6) return "early morning";
  if (hour >= 6 && hour < 11) return "morning";
  if (hour >= 11 && hour < 14) return "midday";
  if (hour >= 14 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 21) return "evening";
  return "night";
}

// Pad daypart to a fixed visual width so rows align. The longest label is
// "early morning" (15 chars) → "(early morning)" (17). Pad all daypart
// columns to 17 chars; rollup rows render as 17 spaces.
function padDaypart(d: string | null): string {
  const s = d ? `(${d})` : "";
  return s.padEnd(17);
}

/** Per-source detail renderer. Tiny — this is the ONLY source-specific synthesis code. */
export type Renderer = (e: Event, ctx?: RenderContext) => string;

// Strip the child grain's own cite prefix from each line of its content/summary
// so the parent narrator doesn't see (and copy) child-grain cite tokens.
// Atom content is `sentences.join("\n")` where each sentence starts with a
// short-id cite block like `#eib0 ` or `#ec6t, #ec6u ` — applied per-line via
// the /m flag so every sentence gets cleaned, not just the first. /g for all
// matches; [a-z0-9]+ covers both renew-style short-ids and engram-native
// positional digits (#1, #2). The parent grain applies its own #N positional
// cites at its level; child cites would be both temptation (model copies
// them) and confusion (different grain's numbering).
const STRIP_CHILD_CITES = /^#[a-z0-9]+(?:,\s*#[a-z0-9]+)*\s+/gm;

/**
 * Rollup rows (engram-source synthetic events representing narrated child legos).
 * CRITICAL: render the CHILD CONTENT (rich) when present, falling back to
 * SUMMARY only if content is missing. Substance must survive the fractal —
 * if we render only summary here, parent grains see vague-of-vague-of-vague.
 * Grain shows as a small bracket prefix; no "engram tick_narrated" verb soup.
 */
const engramRenderer: Renderer = (e, _ctx) => {
  const p = e.payload as Record<string, unknown>;
  // Passive-summary events from day_pass's buildPassiveRollup blend carry a
  // pre-formatted one-liner (e.g., "← email from X: subject", "[cal] Title").
  // Render that directly — no [rollup] prefix, no summary lookup.
  if (e.type === "passive_summary") {
    return trim(clean(String(p.one_line ?? "")), 260);
  }
  // Strip BEFORE clean — clean collapses newlines, so per-line cite anchors
  // (^...gm) would only match the very first cite after collapsing.
  // NO LENGTH CAP: child content is curated (PRESERVE SPECIFIC IDENTIFIERS
  // rule at lower grains keeps it concrete + bounded). Caps here would chop
  // exactly the identifiers we asked to preserve — see day-3 output where
  // "increasing D-2026-05-13 content from 3064 to…" was the truncation
  // marker leaked from a 600-char cap. Qwen3-30B's 262K context handles
  // the full content fine; ROLLUP_CHARS was a pre-engram-native vestige.
  const raw = String(p.content ?? p.summary ?? "");
  const stripped = raw.replace(STRIP_CHILD_CITES, "");
  const text = clean(stripped);
  // No coord prefix — coord labels like `[A-12668]` visually collided with
  // the BASE prompt's `[subagent]` actor convention (base-prompt.ts:81),
  // causing the model to copy coord brackets into prose as if they were
  // subagent identifiers. The cite system (#N positional) is sufficient
  // for the model to reference items; coord is reachable via DB lookup
  // when an agent drills down from a parent narration.
  return text;
};

// PROSE FORMAT (2026-05-14): the `{source} {type}` prefix that used to lead
// every non-engram row (e.g., `gmail email_received ...`) is now
// dropped unconditionally. Each connector renderer produces self-describing
// prose, so the prefix is redundant noise that bloated rows and gave the
// LLM extra tokens to paraphrase. Kept here as a record of the historical
// shape; the set is no longer consulted (see renderRow below).
const SOURCE_HIDDEN_IN_ROW = new Set<string>(["engram"]);

const agentRenderer: Renderer = (e, _ctx) => {
  // Defensive guard: grouper-level filter in Phase 3 already strips
  // agent_read events before grouping, but keep this here as belt-and-
  // suspenders in case the filter is ever bypassed.
  if (e.type === "agent_read") return "";

  if (e.type.startsWith("note_")) {
    const p = e.payload as Record<string, unknown>;
    const kind = e.type.slice(5);
    const text = typeof p.text === "string" ? p.text : "";
    const truncated = text.length > 80 ? text.slice(0, 77) + "..." : text;
    return `agent ${kind} "${truncated}"`;
  }

  // Fallback for unknown agent-source event types: render a tiny key=value
  // sketch of the first few payload fields. Previously delegated to a shared
  // `defaultRenderer` that handled all sources — now `agent` is the only
  // remaining caller (every data source has its own connector renderer), so
  // the logic is inlined here.
  const p = e.payload as Record<string, unknown>;
  const keys = Object.keys(p).slice(0, 3);
  const bits = keys.map((k) => {
    const v = p[k];
    if (typeof v === "string") return `${k}="${trim(clean(v), 40)}"`;
    if (typeof v === "number") return `${k}=${v}`;
    return `${k}=${typeof v}`;
  });
  return bits.join(" ");
};

// Life-modality renderers (additive). These source names NEVER appear in
// production data, so prod timelines are byte-identical — they only fire when an
// ingested device-life corpus (e.g. LifeBench) is narrated via the legacy
// buildTimelineForGrain("atom") raw-event path. They MIRROR the channel prose of
// src/narrate/atom-render.ts so a channel reads identically regardless of which
// render path produced it. `renderRow` throws on any unregistered source, so
// these MUST exist to keep the new sources from breaking that path.
function tlUserLabel(ctx?: RenderContext): string {
  return resolveJournalKeeper(ctx?.user) ?? "User";
}
const smsRenderer: Renderer = (e, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const body = trim(clean(String(p.body ?? p.text ?? "")), 300);
  const contact = String(p.sender_name ?? "a contact");
  return e.type === "sms_sent" ? `${tlUserLabel(ctx)} texted ${contact}: "${body}"` : `${contact} texted: "${body}"`;
};
const callRenderer: Renderer = (e, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const contact = String(p.contact ?? "a contact");
  const mins = p.minutes != null ? `, ${String(p.minutes)} min` : "";
  const result = p.result ? `, ${String(p.result).toLowerCase()}` : "";
  return e.type === "call_outgoing"
    ? `${tlUserLabel(ctx)} called ${contact} (phone${mins}${result})`
    : `${contact} called ${tlUserLabel(ctx)} (phone${mins}${result})`;
};
const pushRenderer: Renderer = (e, _ctx) => {
  const p = e.payload as Record<string, unknown>;
  const app = String(p.app ?? "an app");
  const title = trim(clean(String(p.title ?? "")), 120);
  const text = trim(clean(String(p.text ?? "")), 200);
  return `Notification from ${app}: "${title}"${text ? ` — ${text}` : ""}`;
};
const photoRenderer: Renderer = (e, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const caption = trim(clean(String(p.caption ?? p.text ?? "")), 300);
  const loc = p.location ? ` (at ${trim(clean(String(p.location)), 80)})` : "";
  return `${tlUserLabel(ctx)} took a photo${loc}: "${caption}"`;
};
// LOCKED FIX (2026-06-29): the note-body cap was 600, which CHOPPED document/table
// content out of atoms BEFORE they were stored + embedded (RHELM doc atoms lost
// their table rows — proven: a gold table row lived in 1 raw_event but 0 narrated
// legos; re-rendering the same events with the cap lifted recovered it, no LLM).
// SAME bug-class removed from engram-rollups 2026-05-23 (914d285) but left here.
// Lifted to NOTE_TEXT_CAP. noteRenderer is ATOM-GRAIN ONLY (day/week roll up child
// SUMMARIES via legosToSyntheticEvents, never raw notes), and each atom is already
// bounded by MAX_ATOM_PAYLOAD=50K, so this only enlarges atom-grain render within an
// existing bound. Env-overridable (ENGRAM_NOTE_CAP) for re-render/bench experiments.
const NOTE_TEXT_CAP = Number(process.env.ENGRAM_NOTE_CAP) || 8000;
const noteRenderer: Renderer = (e, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const title = trim(clean(String(p.title ?? "")), 120);
  const text = trim(clean(String(p.text ?? "")), NOTE_TEXT_CAP);
  return `${tlUserLabel(ctx)} wrote a note "${title}": "${text}"`;
};
const healthRenderer: Renderer = (e, _ctx) => {
  const p = e.payload as Record<string, unknown>;
  const text = trim(clean(String(p.text ?? p.summary ?? "")), 400);
  return `Health log: ${text}`;
};

// Synthetic renderers for engram-internal events: rollups (engram source)
// and agent notes (agent source). These are NOT data sources, so they don't
// live in src/connectors/; they're handled here. All seven data sources
// (claude, codex, git, gmail, calendar, openclaw) are looked up
// dynamically from connectorMap.
const syntheticRenderers: Record<string, Renderer> = {
  engram: engramRenderer,
  agent: agentRenderer,
  // life-modalities (additive; never present in production data — see note above)
  sms: smsRenderer,
  call: callRenderer,
  push: pushRenderer,
  photo: photoRenderer,
  note: noteRenderer,
  health: healthRenderer,
};

function renderRow(e: Event, refTs: number, ctx?: RenderContext): string {
  // Look up data-source renderer from connectorMap, falling back to synthetic
  // renderers for engram-internal sources (engram rollups, agent notes).
  const r = connectorMap[e.source]?.render ?? syntheticRenderers[e.source];
  if (!r) {
    throw new Error(
      `no renderer registered for source: ${e.source}. ` +
      `Register a connector in src/connectors/<source>/ or a synthetic ` +
      `renderer in src/render/timeline.ts.`,
    );
  }
  const detail = r(e, ctx);
  if (detail === "") return "";
  // Skip dayparts for synthetic rollup rows (their ts isn't a real event time).
  // Real-event engram-source rows (passive_summary) DO get dayparts.
  const dp = isRollupRow(e) ? null : dayPart(e.ts);
  const dpStr = padDaypart(dp);
  // Cite markers (previously "(e2j)" base36, briefly "(#15643)" decimal) were
  // dropped entirely from row rendering. They were opaque to readers, untraceable
  // to source events, and the narrator LLM was reading short-letter base36 cites
  // as names ("ec2j asked about..."). Verified via grep that no code parses them
  // from narration content — purely display-only with negative value.
  //
  // Always render body-only — every connector renderer now produces
  // self-describing prose (e.g., `An email arrived from bob: "..."`).
  // The historical `${source} ${type}` prefix was redundant once bodies
  // became explicit sentences. See SOURCE_HIDDEN_IN_ROW above for context.
  return `${fmtOffset(e.ts, refTs)} ${dpStr} ${detail}`;
}

export interface RenderTimelineOptions {
  /**
   * Prepend `#N ` to each non-empty row so the row becomes an ITEM the
   * narrator can cite positionally. Required for any timeline fed to a
   * session/day/week LLM prompt — the grain prompts instruct the model
   * "Each begins with #N ..." and validate that the model's cites are in
   * `#\d+` form. Without this flag the model has no #N cite to anchor on
   * and will hallucinate a cite from whatever numeric-looking token it sees
   * first per line (typically the rendered HH:MM column → `#13:04`). Default
   * false so test callers that only verify render shape are unaffected.
   */
  numberItems?: boolean;
}

/** Render events as a wall-clock timeline. Each row is prefixed with HH:MM
 *  (local TZ) plus a daypart. `refTs` is accepted for back-compat with older
 *  callers but no longer affects output — every row carries an absolute time. */
export function renderTimeline(
  events: Event[],
  refTs?: number,
  ctx?: RenderContext,
  opts?: RenderTimelineOptions,
): string {
  if (events.length === 0) return "";
  const sorted = events.slice().sort((a, b) => a.ts - b.ts);
  const ref = refTs ?? sorted[0]!.ts;
  const rows = sorted
    .map((e) => renderRow(e, ref, ctx))
    .filter((row) => row !== "");
  if (opts?.numberItems) {
    return rows.map((row, i) => `#${i + 1} ${row}`).join("\n");
  }
  return rows.join("\n");
}
