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

// Prefix each row with the local time as HH:MM, padded to 7 characters, and the part of the day.
// `refTs` is not used.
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
  "atom_narrated",       // atom rollups carry their own time-of-day signal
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
// the /m flag so every sentence is cleaned, not only the first. The pattern accepts short ids and
// numbers (#1, #2). The parent has its own #N cites, and the model would copy or mix up the others.
const STRIP_CHILD_CITES = /^#[a-z0-9]+(?:,\s*#[a-z0-9]+)*\s+/gm;

/**
 * Rollup rows (engram-source synthetic events representing narrated child legos).
 * Renders the child's content, and its summary only if there is no content: with summaries of
 * summaries the higher grains lose all detail. The grain is a short prefix in brackets.
 */
const engramRenderer: Renderer = (e, _ctx) => {
  const p = e.payload as Record<string, unknown>;
  // An event with a finished one-line text is rendered as it is.
  if (e.type === "passive_summary") {
    return trim(clean(String(p.one_line ?? "")), 260);
  }
  // Remove cites before clean(): it joins the lines, and the pattern matches at the start of a line.
  // No length cap: a child's text is already short, and a cap would cut off names and numbers.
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

// Every renderer writes a full sentence, so rows have no `{source} {type}` prefix.
const SOURCE_HIDDEN_IN_ROW = new Set<string>(["engram"]);

const agentRenderer: Renderer = (e, _ctx) => {
  // The grouper already drops agent_read events; this is a second check.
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

// Phone and device sources. No connector produces them; they come from imported data sets such as
// LifeBench. The text mirrors src/narrate/atom-render.ts, so a channel reads the same on both paths.
// `renderRow` throws for a source without a renderer.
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
// The cap on a note's text. A small cap would cut the tables out of a document before it is stored
// and embedded. Used only for atoms, and MAX_ATOM_PAYLOAD limits the whole atom. ENGRAM_NOTE_CAP
// overrides it.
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
  // No cite markers and no source prefix: the model reads a short id such as "ec2j" as a name, and
  // each renderer already writes a full sentence.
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

/**
 * Render events as a timeline. Each row starts with HH:MM (local time) and the part of the day.
 * `refTs` is accepted but has no effect.
 */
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
