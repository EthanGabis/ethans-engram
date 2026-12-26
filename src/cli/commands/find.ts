// `engram find <query>` — one-shot retrieval. Combines `engram search` +
// `engram <event-id>` into a single round-trip: returns top-N hits with
// full payloads inline. Beats gmail-MCP's 2-call (search_threads +
// get_thread) pattern for retrieval-shaped questions.

import type { Database } from "bun:sqlite";
import {
  searchRawEvents,
  searchLegos,
  getLego,
  sanitizeFtsQuery,
  mapRawEventRow,
  type RawSearchHit,
  type SearchHit,
  type RawEventRow,
} from "../../db";
import { buildEventDrilldown } from "../event-view";
import { fmtAgo, fmtLocal, nowSeconds, asofCutoff } from "../../clock";
import { legoToDateCoord, legoCoordToDate } from "../../render/tree-coord";
import { breadcrumb } from "../../render/tree-view";
import { redact } from "../../render/redact";
import { searchNotes, type NoteSearchHit } from "../../db/notes";
import { heatfindIndexed, renderHeatfind } from "../../heatfind/query";
import { ollamaReachable } from "../../heatfind/embed";

export interface FindArgs {
  query: string;
  scope?: "raw" | "legos";
  top?: number;
  source?: string;
  since?: number; // unix seconds — drop hits older than this
}

// `find "x" in <token>` — restrict retrieval to a SOURCE (mail/notes/chat…) or a GRAIN (atoms/days…). The
// agent surface is flag-free, so this is a trailing `in <word>` positional, not a flag. Words are AGENT-NATURAL
// (mail, notes, chat) and map to engram's internal source/grain; an unknown word after `in` is NOT a filter
// (it stays part of the query). `source` filters via legos.stats.$.source (query-time, no re-index).
export type FindFilter = { grain?: string; source?: string };
const FIND_FILTERS: Record<string, FindFilter> = {
  mail: { source: "gmail" }, email: { source: "gmail" }, emails: { source: "gmail" },
  notes: { source: "note" }, note: { source: "note" }, doc: { source: "note" }, docs: { source: "note" }, document: { source: "note" }, documents: { source: "note" },
  chat: { source: "claude" }, chats: { source: "claude" }, conversation: { source: "claude" }, conversations: { source: "claude" }, messages: { source: "claude" },
  git: { source: "git" }, commits: { source: "git" }, calendar: { source: "calendar" }, events: { source: "calendar" },
  atoms: { grain: "atom" }, atom: { grain: "atom" }, days: { grain: "day" }, day: { grain: "day" }, weeks: { grain: "week" }, week: { grain: "week" },
};

// Parse `find`'s post-verb tokens into { query, limit, windowTok, filter }. The three trailing options — a limit
// (pure int), a window (a date token: isWindow injected so this stays pure/testable), and an `in <filter>` — are
// peeled GREEDILY from the END in any order, stopping at the first real query word. Trailing-only by construction:
// a mid-query "in chat" (with query words after it) is never stripped — only an `in <filter>` at the tail is. Each
// option is taken at most once; the loop's length guards keep at least one query word (an `in <filter>` needs ≥3
// tokens so a query word survives the 2-token pop). The caller resolves windowTok → the actual window range.
export function parseFindArgs(rest: string[], isWindow: (t: string) => boolean): { query: string; limit?: number; windowTok?: string; filter: FindFilter } {
  const out = rest.slice();
  let limit: number | undefined, windowTok: string | undefined;
  const filter: FindFilter = {};
  while (out.length >= 2) {
    const last = out[out.length - 1]!;
    if (limit === undefined && /^\d+$/.test(last)) { limit = parseInt(out.pop()!, 10); continue; }
    if (windowTok === undefined && isWindow(last)) { windowTok = out.pop()!; continue; }
    if (!filter.grain && !filter.source && out.length >= 3 && out[out.length - 2]!.toLowerCase() === "in") {
      const f = FIND_FILTERS[last.toLowerCase()];
      if (f) { Object.assign(filter, f); out.pop(); out.pop(); continue; }
    }
    break;
  }
  return { query: out.join(" "), limit, windowTok, filter };
}

// Multi-word queries default to FTS5 phrase matching, which fails when the
// exact bigram isn't in the index. For retrieval-shaped questions the agent
// usually means "any of these tokens" — auto-OR if no explicit operator.
export function liberalizeQuery(q: string): string {
  const trimmed = q.trim();
  if (!trimmed) return trimmed;
  if (/\b(AND|OR|NOT|NEAR)\b/.test(trimmed)) return trimmed;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  if (trimmed.includes("*")) return trimmed;
  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length <= 1) return trimmed;
  // Quote each token: the injected OR makes sanitizeFtsQuery treat the query
  // as explicit FTS syntax and skip quoting, so an unquoted hyphen/dot token
  // ("three-move") would reach FTS5 raw and throw "no such column".
  return tokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

export interface FindRawHit {
  short_id: string;
  ts: number;
  when: string;
  kind: string;
  container_coord: string | null;
  snippet: string;
  payload: Record<string, unknown>;
}

export interface FindLegoHit {
  coord: string;
  grain: string;
  end_ts: number;
  when: string;
  summary: string;
  snippet: string;
  full_content: string;
}

export interface FindResult {
  data: {
    ok: true;
    query: string;
    scope: "raw" | "legos";
    total_hits: number;
    hits: FindRawHit[] | FindLegoHit[];
  };
  meta: { query: string; scope: "raw" | "legos"; top: number };
}

export function handleFind(db: Database, args: FindArgs): FindResult {
  const scope = args.scope ?? "raw";
  const top = args.top ?? 5;
  const now = nowSeconds();
  const fts_query = liberalizeQuery(args.query);

  if (scope === "raw") {
    const opts: { limit: number; source?: string } = { limit: top };
    if (args.source) opts.source = args.source;
    let hits: RawSearchHit[] = searchRawEvents(db, fts_query, opts);
    if (args.since !== undefined) {
      const cutoff = args.since;
      hits = hits.filter((h) => h.ts >= cutoff);
    }
    const enriched: FindRawHit[] = [];
    for (const h of hits) {
      const row = db
        .query(`SELECT * FROM raw_events WHERE id = ?`)
        .get(h.id) as any;
      if (!row) continue;
      const ev: RawEventRow = mapRawEventRow(db, row);
      const drill = buildEventDrilldown(ev, db);
      const payload =
        drill.payload && typeof drill.payload === "object"
          ? (drill.payload as Record<string, unknown>)
          : {};
      enriched.push({
        short_id: h.short_id,
        ts: h.ts,
        when: `${fmtAgo(h.ts, now)} · ${fmtLocal(h.ts, { withSeconds: true })}`,
        kind: `${h.source}:${h.type}`,
        container_coord: drill.container ? drill.container.coord : null,
        snippet: h.snippet,
        payload,
      });
    }
    return {
      data: { ok: true, query: fts_query, scope, total_hits: enriched.length, hits: enriched },
      meta: { query: fts_query, scope, top },
    };
  }

  // scope === "legos"
  const legoHits: SearchHit[] = searchLegos(db, fts_query, { limit: top });
  const enriched: FindLegoHit[] = legoHits.map((h) => {
    const lego = getLego(db, h.coord);
    return {
      coord: h.coord,
      grain: h.grain,
      end_ts: h.end_ts,
      when: fmtAgo(h.end_ts, now),
      summary: h.summary ?? "",
      snippet: h.snippet,
      full_content: (lego?.content as string | undefined) ?? "",
    };
  });
  return {
    data: { ok: true, query: fts_query, scope, total_hits: enriched.length, hits: enriched },
    meta: { query: fts_query, scope, top },
  };
}

// ---------------------------------------------------------------------------
// renderFind — unified agent-facing TEXT search across legos + raw events
// ---------------------------------------------------------------------------
// Single call that fans out to both FTS tables, merges hits recency-first,
// and emits a plain-text screen the agent can read directly. JIDs are
// resolved to names via the redact water filter before returning.
//
// Signature (stable — the CLI rewires handleFind to this in a later phase):
//
//   renderFind(db, query, limit?) → string
//
// - Applies liberalizeQuery then sanitizeFtsQuery so hyphenated / dotted /
//   multi-word natural queries never crash FTS5.
// - Lego hits: breadcrumb/coord + keyword snippet.
// - Raw event hits: source + relative-when + keyword snippet.
// - Both lists are merged and sorted by recency (end_ts / ts desc).
// - Default limit 12.
// ---------------------------------------------------------------------------

const DEFAULT_FIND_LIMIT = 12;

/** One note hit: the dates it links to, then its text. The caller runs redact(). */
function noteLine(db: Database, h: NoteSearchHit): string {
  const dates = h.edges
    .map((c) => legoToDateCoord(db, c) ?? legoCoordToDate(c))
    .filter((d): d is string => !!d);
  const linked = dates.length ? ` · linked to ${dates.join(", ")}` : "";
  const snip = h.text.replace(/\s+/g, " ").trim();
  return `📝 note${linked}\n    "${snip.length > 130 ? snip.slice(0, 130) + "…" : snip}"`;
}

const HEAT_NOTE_LIMIT = 5;

/** Notes that match by word, to print after the heatmap: notes have no vectors. */
function matchingNotes(db: Database, query: string): string {
  const cut = asofCutoff();
  let hits: NoteSearchHit[] = [];
  try {
    hits = searchNotes(db, sanitizeFtsQuery(liberalizeQuery(query)), HEAT_NOTE_LIMIT).filter((h) => cut == null || h.ts < cut);
  } catch {
    // a notes error must not discard the heatmap
  }
  if (hits.length === 0) return "";
  return "\n\n" + redact(["notes that match:", ...hits.map((h) => noteLine(db, h))].join("\n"));
}

/** Unified agent-facing text search across legos + raw events. */
export function renderFind(db: Database, query: string, limit?: number, window?: { start: number; end: number; label?: string }, filter?: FindFilter): string {
  const effectiveLimit = limit ?? DEFAULT_FIND_LIMIT;
  if (!query.trim()) return `usage: engram find "<keyword>"`;

  const fts_query = sanitizeFtsQuery(liberalizeQuery(query));
  const now = nowSeconds();
  // AS-OF cutoff: in simulated/benchmark mode, never surface hits dated on/after "now".
  const cut = asofCutoff();
  const win: { since?: number; until?: number } = window ? { since: window.start, until: window.end } : {};
  if (cut != null) win.until = win.until != null ? Math.min(win.until, cut) : cut;

  // ── lego hits ──────────────────────────────────────────────────────────
  // A `find "x" in <filter>` restricts to a GRAIN (atoms/days) or a SOURCE (mail/notes/chat). Source filters
  // legos by stats.$.source; a grain filter narrows to that grain. (Heatfind is the primary path — this keyword
  // floor only runs when the vector index is absent/Ollama is down, so it stays best-effort.)
  let legoHits: SearchHit[] = [];
  try {
    legoHits = searchLegos(db, fts_query, { limit: effectiveLimit, ...win, grain: filter?.grain, source: filter?.source });
  } catch {
    // FTS error on this DB (e.g. no legos yet) — degrade gracefully
  }

  // ── raw event hits ─────────────────────────────────────────────────────
  // A grain filter is legos-only (raw events have no grain) → skip raw when one is set; a source filter narrows raw too.
  let rawHits: RawSearchHit[] = [];
  if (!filter?.grain) {
    try {
      rawHits = searchRawEvents(db, fts_query, { limit: effectiveLimit, ...win, source: filter?.source });
    } catch {
      // FTS error on this DB — degrade gracefully
    }
  }

  // ── note hits ──────────────────────────────────────────────────────────
  // Lightweight cross-links the agent wrote. searchNotes is side-effect-free
  // (returns [] if no note has ever been written on this DB) and sanitizes the
  // query itself, so we pass the liberalized form and let it re-sanitize.
  // Skipped under any filter — agent CONNECTING notes are neither a connector source nor a memory grain.
  let noteHits: NoteSearchHit[] = [];
  if (!filter?.grain && !filter?.source) {
    try {
      noteHits = searchNotes(db, fts_query, effectiveLimit);
    } catch {
      // FTS error / no notes table — degrade gracefully
    }
    if (cut != null) noteHits = noteHits.filter((h) => h.ts < cut); // searchNotes has no time bound
  }

  if (legoHits.length === 0 && rawHits.length === 0 && noteHits.length === 0) {
    return `no matches for "${query}"${window?.label ? ` in ${window.label}` : ""}.`;
  }

  // ── Unify + sort recency-first ─────────────────────────────────────────
  type UnifiedHit =
    | { kind: "lego"; ts: number; line: string }
    | { kind: "raw"; ts: number; line: string }
    | { kind: "note"; ts: number; line: string };

  const unified: UnifiedHit[] = [];

  for (const h of legoHits) {
    const dc = legoToDateCoord(db, h.coord);
    if (!dc) continue;
    const crumb = breadcrumb(dc);
    const snip = (h.snippet || h.summary || "").replace(/\s+/g, " ").trim();
    const snippetLine = snip.length > 130 ? snip.slice(0, 130) + "…" : snip;
    unified.push({
      kind: "lego",
      ts: h.end_ts,
      line: `${crumb}\n    ${snippetLine}`,
    });
  }

  for (const h of rawHits) {
    const when = fmtAgo(h.ts, now);
    const snip = h.snippet.replace(/\s+/g, " ").trim();
    const snippetLine = snip.length > 130 ? snip.slice(0, 130) + "…" : snip;
    unified.push({
      kind: "raw",
      ts: h.ts,
      line: `${h.source}:${h.type}  ${when}\n    ${snippetLine}`,
    });
  }

  for (const h of noteHits) unified.push({ kind: "note", ts: h.ts, line: noteLine(db, h) });

  // Sort recency-first
  unified.sort((a, b) => b.ts - a.ts);

  // Cap to limit
  const shown = unified.slice(0, effectiveLimit);

  const out: string[] = [
    `${shown.length} result${shown.length !== 1 ? "s" : ""} for "${query}":`,
    "",
  ];
  for (const hit of shown) {
    out.push(hit.line, "");
  }

  return redact(out.join("\n"));
}

// ---------------------------------------------------------------------------
// renderFindOrHeat — the find ROUTER (heatfind when ready, keyword floor else)
// ---------------------------------------------------------------------------
// `engram find` routes through the meaning-based heatfind heatmap WHEN the
// vector index exists AND Ollama is reachable; otherwise it is the keyword FTS
// `renderFind` exactly as before. The `heatfindIndexed(db)` gate is a cheap
// SYNCHRONOUS count — when no index exists (prod until a build runs) it
// short-circuits to keyword with ZERO added latency and byte-identical output,
// so wiring this in cannot change live `find`. Any heatfind error (embed
// timeout, Ollama drop mid-call) falls through to keyword, so routing can never
// make `find` worse than the keyword floor it already had.
//
// Both render paths pre-redact internally (renderFind / renderHeatfind each end
// in redact()), so the caller emits the result directly.
//
// deps are injectable for unit-testing the routing decision without a real index.
// ---------------------------------------------------------------------------
export async function renderFindOrHeat(
  db: Database,
  query: string,
  limit?: number,
  deps: {
    indexed?: (db: Database) => boolean;
    reachable?: () => Promise<boolean>;
    heat?: (db: Database, q: string, opts?: { window?: { start: number; end: number; label?: string }; grain?: string; source?: string }) => Promise<string>;
    keyword?: (db: Database, q: string, l?: number, w?: { start: number; end: number; label?: string }, f?: FindFilter) => string;
  } = {},
  window?: { start: number; end: number; label?: string }, // last so the deps test-seam stays the 4th positional
  filter?: FindFilter, // `find "x" in <mail|notes|chat|atoms|days>` — source/grain restriction (both paths)
): Promise<string> {
  const indexed = deps.indexed ?? heatfindIndexed;
  const reachable = deps.reachable ?? ollamaReachable;
  const heat = deps.heat ?? renderHeatfind;
  const keyword = deps.keyword ?? renderFind;

  if (!query.trim()) return keyword(db, query, limit, window, filter);
  // EVERY heatfind step is inside the try — INCLUDING indexed(db). A corrupt/locked
  // lego_vectors (which the old keyword find never touched) must not crash find: any
  // failure here degrades to the keyword floor, preserving "find can never be worse".
  try {
    if (indexed(db) && (await reachable())) {
      const map = await heat(db, query, { window, grain: filter?.grain, source: filter?.source });
      return window || filter?.grain || filter?.source ? map : map + matchingNotes(db, query);
    }
  } catch {
    // index-probe / embed / render error — degrade to the keyword floor
  }
  return keyword(db, query, limit, window, filter);
}
