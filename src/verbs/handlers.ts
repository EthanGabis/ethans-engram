// Pure handler functions extracted from src/cli/index.ts. These are the data
// layer for both the CLI (which wraps each handler in ok()/fail()/console.log)
// and the HTTP server (which serializes the same return values into
// JSON envelopes).
//
// Contract: every handler is a pure function over (db, typed-args). It either
// returns a HandlerResult or throws a HandlerError. No process.exit, no
// stdout writes, no stdin reads.
//
// HandlerResult shape lets CLI and HTTP render the same data differently:
//   - data:      structured object — what JSON_MODE / HTTP serializes
//   - meta:      optional metadata (count, query echoes) for the JSON envelope
//   - prettyStr: optional pre-rendered TTY string — CLI prints this in non-
//                JSON_MODE; HTTP ignores
//   - workspace: optional WorkspaceArgs — handlers that emit the ERP shell
//                (HOME, COMPOSE, MEMORY, PROTOCOL) return this; CLI calls
//                emitWorkspace(); HTTP serializes the JSON form
//
// Exactly one of {data, workspace} is set per result.

import type { Database } from "bun:sqlite";
import {
  dbStats, defaultDbPath, getDirtyLegos, listSubjects, getLegosByGrain,
  searchLegos, searchRawEvents, getLegosBySubject,
  dbCoverage, dbCoverageByDay,
  getRawEvents, getRawEventsForDisplay,
  getLastPollTs,
  shortIdOf,
  getLego, getLatestLego, getPrevLego, getNextLego,
  getEventByShortId, getEventByNaturalId,
  getChildLegos, getParentLego, getEventIdsForLego,
  countDisplayableEventsForLego,
  getLegosInRange, getSubjectsForLegos, getNotesInRange,
  getLifelineForSubject, getConvergencesInRange,
  type SearchHit, type RawSearchHit, type RawEventRow,
  type TimeGrain,
} from "../db";
import type { Lego, Subject } from "../types";
import { fmtAgo, fmtLocal, nowSeconds } from "../clock";
import { loadConfig, configPath } from "../config";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Inline package.json at module-load time so `engram version` doesn't fs-read
// on every call.
import pkgJson from "../../package.json" with { type: "json" };
import { dayCoordToTsRange } from "../grouper/day";
import { parseTreeCoord, dayLegoCoord } from "../render/tree-coord";
import { weekCoord, weekCoordToTsRange } from "../grouper/week";
import { resolveToken, resolveGrainAlias } from "../cli/token";
import { DISPLAYABLE_EVENT_SQL } from "../events/predicates";
import { buildSnapshotData, type SnapshotData } from "../cli/commands/snapshot";
import { renderHookJson, buildInjection } from "../cli/commands/snapshot-render";
import { SKILL_TEXT } from "../cli/skill-text";
import { buildEventDrilldown, type EventDrilldownView } from "../cli/event-view";
import type { WorkspaceArgs } from "../cli/workspace";
import {
  deriveSessionId, deriveBreadcrumb, computeAlerts, deriveReciprocity,
} from "../cli/workspace-derivers";

// =====================
// Error contract
// =====================

/**
 * Thrown by handlers to signal a recoverable error the caller should surface.
 * CLI catches and calls fail() (which writes JSON or stderr + exits with code).
 * The HTTP server turns it into {ok: false, error: {code, message}}.
 */
export class HandlerError extends Error {
  constructor(
    public code: string,
    message: string,
    public exitCode: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "HandlerError";
  }
}

// =====================
// Result shape
// =====================

export interface HandlerResult<T = unknown> {
  data?: T;
  meta?: Record<string, unknown>;
  prettyStr?: string;
  // workspace is set by handlers that emit the ERP shell. Imported lazily to
  // avoid a hard dep on workspace types from non-shell handlers.
  workspace?: unknown; // WorkspaceArgs — kept loose to avoid circular deps
}

// =====================
// Simple read handlers
// =====================

/**
 * `engram version` / `--version` / `-v` — return the package version.
 * Reads from the bundled package.json (inlined at module-load). No DB access.
 */
export function handleVersion(): HandlerResult<{ version: string }> {
  const version = pkgJson.version ?? "0.0.0";
  return {
    data: { version },
    prettyStr: `engram ${version}`,
  };
}

/**
 * `engram stats` — row counts across raw_events, event_subjects, and lego
 * grain tables. Cheap (one COUNT(*) per table).
 */
export function handleStats(db: Database): HandlerResult<Record<string, number>> {
  const stats = dbStats(db);
  const lines: string[] = [`db: ${defaultDbPath()}`];
  for (const [k, v] of Object.entries(stats)) lines.push(`  ${k}: ${v}`);
  return {
    data: stats,
    meta: { db_path: defaultDbPath() },
    prettyStr: lines.join("\n"),
  };
}

/**
 * Returns a sanitized copy of the config for display purposes only.
 * - sources.calendar.ical_url  → "set ✓"  (omitted if absent)
 * - user.primary.phone         → "set ✓"  (omitted if absent)
 * - filter_rules, filter_dismissed, meta   → omitted entirely
 * - user.primary.email         → kept verbatim
 * Raw config WRITE paths are never routed through this — they see the full object.
 */
export function sanitizeConfigForDisplay(cfg: Record<string, unknown>): Record<string, unknown> {
  // Deep-clone via JSON so we don't mutate the live cached config.
  const c: Record<string, unknown> = JSON.parse(JSON.stringify(cfg));

  // Mask calendar ical_url
  const sources = c.sources;
  if (sources && typeof sources === "object" && !Array.isArray(sources)) {
    const srcs = sources as Record<string, unknown>;
    const cal = srcs.calendar;
    if (cal && typeof cal === "object" && !Array.isArray(cal)) {
      const calObj = cal as Record<string, unknown>;
      if (calObj.ical_url !== undefined) {
        calObj.ical_url = "set ✓";
      }
    }
  }

  // Mask phone in user.primary
  const user = c.user;
  if (user && typeof user === "object" && !Array.isArray(user)) {
    const userObj = user as Record<string, unknown>;
    const primary = userObj.primary;
    if (primary && typeof primary === "object" && !Array.isArray(primary)) {
      const primaryObj = primary as Record<string, unknown>;
      if (primaryObj.phone !== undefined) {
        primaryObj.phone = "set ✓";
      }
    }
  }

  // Omit sensitive / large / volatile top-level keys
  delete c.filter_rules;
  delete c.filter_dismissed;
  delete c.meta;

  return c;
}

/**
 * `engram config` — print current effective config (env + ~/.engram/config.json
 * merged through DEFAULT_CONFIG). Path returned in meta for visibility.
 *
 * The `data` is a sanitized config object so display consumers don't see
 * raw credentials (ical_url, phone). The sanitized copy is also the basis
 * for `prettyStr`. Raw config WRITE paths bypass this handler entirely.
 */
export function handleConfig(): HandlerResult<unknown> {
  const cfg = loadConfig();
  const path = configPath();
  const sanitized = sanitizeConfigForDisplay(cfg as unknown as Record<string, unknown>);
  return {
    data: sanitized,
    meta: { path },
    prettyStr: `path: ${path}\n${JSON.stringify(sanitized, null, 2)}`,
  };
}

/**
 * `engram dirty` — list legos awaiting (re-)narration. Reactive daemon picks
 * these up on its next poll; users surface this when they want to see what's
 * about to be processed.
 */
export interface DirtyRow {
  coord: string;
  grain: string;
  dirty_since: number;
  content_len: number;
}
export function handleDirty(db: Database): HandlerResult<DirtyRow[]> {
  const rows = getDirtyLegos(db);
  return {
    data: rows,
    meta: { count: rows.length },
  };
}

/**
 * `engram subjects` — top subjects by displayable-event count. Filterable by
 * kind (project/person/etc) and substring search on subject id.
 */
export interface SubjectsArgs {
  limit?: number;
  kind?: string;
  search?: string;
}
export function handleSubjects(
  db: Database,
  args: SubjectsArgs = {},
): HandlerResult<Array<{ id: string; kind: string; event_count: number }>> {
  const subs = listSubjects(db, args);
  return {
    data: subs,
    meta: args as Record<string, unknown>,
  };
}

/**
 * `engram list <grain> [--limit N]` — paginated browse of recent legos for
 * one grain (defaults to "day", limit 20). Returns the compact rendering
 * shape the agent uses for navigation.
 *
 * Result attaches the raw `Lego[]` as a top-level `_legos` field so the
 * CLI's TTY path can use it for prettyLegoList without a second query.
 * Like all `_*` fields on HandlerResult, HTTP serialization must filter
 * underscore-prefixed keys to avoid leaking internal CLI optimization
 * data into HTTP responses.
 */
export interface ListArgs {
  grain?: Lego["grain"];
  limit?: number;
}
export interface CompactLegoRow {
  coord: string;
  grain: string;
  summary: string;
  when: string;
  view: string;
}
export function handleList(
  db: Database,
  args: ListArgs = {},
): HandlerResult<CompactLegoRow[]> & { _legos: Lego[] } {
  const grain = args.grain ?? "day";
  const limit = args.limit ?? 20;
  const legos = getLegosByGrain(db, grain, { limit });
  const now = nowSeconds();
  const compact: CompactLegoRow[] = legos.map((l) => ({
    coord: l.coord,
    grain: l.grain,
    summary: l.summary ?? "",
    when: fmtAgo(l.end_ts, now),
    view: `engram ${l.coord}`,
  }));
  return {
    data: compact,
    meta: { grain, limit },
    _legos: legos,
  };
}

// =====================
// Search
// =====================

export interface SearchArgs {
  query: string;
  scope?: "legos" | "raw" | "both";
  limit?: number;
  grain?: string;
}

/**
 * `engram search <query> [--scope] [--grain] [--limit]` — FTS5 search across
 * lego summaries (default) or raw events. Default scope is "both" — returns
 * `{legos, raw}` so an agent can scan structured + literal results in one
 * call. Throws BAD_QUERY on FTS5 syntax errors so the agent can correct.
 */
export function handleSearch(
  db: Database,
  args: SearchArgs,
):
  | HandlerResult<SearchHit[]>
  | HandlerResult<RawSearchHit[]>
  | HandlerResult<{ legos: SearchHit[]; raw: RawSearchHit[] }> {
  if (!args.query) throw new HandlerError("MISSING_ARG", "usage: engram search <query>");
  const scope = args.scope ?? "both";
  if (!["legos", "raw", "both"].includes(scope)) {
    throw new HandlerError("BAD_ARG", `invalid --scope: ${scope}. must be one of: legos, raw, both`);
  }
  try {
    if (scope === "legos") {
      const legoOpts: { limit?: number; grain?: string } = {};
      if (args.limit !== undefined) legoOpts.limit = args.limit;
      if (args.grain) legoOpts.grain = args.grain;
      const hits = searchLegos(db, args.query, legoOpts);
      return { data: hits, meta: { query: args.query, scope, ...legoOpts } };
    }
    if (scope === "raw") {
      const rawOpts: { limit?: number } = {};
      if (args.limit !== undefined) rawOpts.limit = args.limit;
      const hits = searchRawEvents(db, args.query, rawOpts);
      return { data: hits, meta: { query: args.query, scope } };
    }
    // scope === "both"
    const legoOpts: { limit?: number; grain?: string } = {};
    if (args.limit !== undefined) legoOpts.limit = args.limit;
    if (args.grain) legoOpts.grain = args.grain;
    const rawOpts: { limit?: number } = {};
    if (args.limit !== undefined) rawOpts.limit = args.limit;
    const legos = searchLegos(db, args.query, legoOpts);
    const raw = searchRawEvents(db, args.query, rawOpts);
    return { data: { legos, raw }, meta: { query: args.query, scope } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/fts5|syntax/i.test(msg)) {
      throw new HandlerError(
        "BAD_QUERY",
        `FTS5 syntax error: ${msg}. try: quote the phrase, remove operators like AND/OR/NEAR/parentheses`,
      );
    }
    throw err;
  }
}

// =====================
// Subject
// =====================

export interface SubjectArgs {
  subjectId: string;
  kind?: string;
  grain?: string;
  limit?: number;
}

/**
 * `engram subject <id|kind:id>` — legos touching one subject, most-recent
 * first. Compact rendering shape for navigation.
 *
 * The CLI accepts both `kind:id` (matches `engram subjects` output) and
 * bare-id-with-`--kind`-flag forms; the parsing of those into SubjectArgs
 * lives at the dispatcher because it's CLI-shape-specific.
 */
export function handleSubject(
  db: Database,
  args: SubjectArgs,
): HandlerResult<CompactLegoRow[]> & { _legos: Lego[] } {
  if (!args.subjectId) {
    throw new HandlerError(
      "MISSING_ARG",
      "usage: engram subject <id>  (or kind:id, e.g. project:TrueTTS)",
    );
  }
  const opts: { kind?: string; grain?: string; limit?: number } = {};
  if (args.kind) opts.kind = args.kind;
  if (args.grain) opts.grain = args.grain;
  if (args.limit !== undefined) opts.limit = args.limit;
  const legos = getLegosBySubject(db, args.subjectId, opts);
  const now = nowSeconds();
  const compact: CompactLegoRow[] = legos.map((l) => ({
    coord: l.coord,
    grain: l.grain,
    summary: l.summary ?? "",
    when: fmtAgo(l.end_ts, now),
    view: `engram ${l.coord}`,
  }));
  return {
    data: compact,
    meta: { subject: args.subjectId, count: compact.length, ...opts },
    _legos: legos,
  };
}

// =====================
// Coverage
// =====================

export interface CoverageArgs {
  range?: string; // "D-2026-04-13..D-2026-04-19" form
}

/**
 * `engram coverage [--range D-A..D-B]` — what data exists, per source. Without
 * --range: per-source min/max/count summary. With --range: day×source matrix
 * for that window.
 */
export function handleCoverage(
  db: Database,
  args: CoverageArgs = {},
): HandlerResult<unknown> {
  if (args.range) {
    const [aTok, bTok] = args.range.split("..");
    if (!aTok || !bTok) {
      throw new HandlerError("BAD_RANGE", "usage: engram coverage --range D-2026-04-13..D-2026-04-19");
    }
    const aRes = resolveToken(aTok);
    const bRes = resolveToken(bTok);
    if (!aRes || !bRes) throw new HandlerError("BAD_RANGE", `could not parse: ${args.range}`);
    const startRange = dayCoordToTsRange(aRes.coord);
    const endRange = dayCoordToTsRange(bRes.coord);
    if (!startRange || !endRange) {
      throw new HandlerError("BAD_RANGE", `could not resolve bounds from: ${args.range}`);
    }
    const matrix = dbCoverageByDay(db, startRange.start, endRange.end);
    return { data: matrix };
  }

  const cov = dbCoverage(db);
  const covWithIso: Record<string, unknown> = {};
  for (const [src, v] of Object.entries(cov)) {
    const { min_ts, max_ts, count } = v;
    covWithIso[src] = {
      min_ts, max_ts, count,
      min_iso: fmtLocal(min_ts),
      max_iso: fmtLocal(max_ts),
    };
  }
  return { data: covWithIso, meta: { _raw: cov } };
}

// =====================
// Status
// =====================

export interface StatusData {
  daemon_running: boolean;
  daemon_pid: number | null;
  lockfile: string;
  watermarks: Record<string, string | null>;
  dirty_count: number;
  next_poll_ts: number | null;
  replay_cursor: string | null;
}

/**
 * `engram status` — daemon liveness probe + per-source watermarks + dirty
 * lego count + estimated next-poll time. Reads ~/.engram/daemon.lock to
 * determine whether the daemon is alive (process.kill(pid, 0) check).
 */
export function handleStatus(db: Database): HandlerResult<StatusData> & { _lines: string[] } {
  const lockfilePath = process.env.ENGRAM_LOCKFILE ?? join(homedir(), ".engram", "daemon.lock");
  let daemon_running = false;
  let daemon_pid: number | null = null;
  if (existsSync(lockfilePath)) {
    const raw = readFileSync(lockfilePath, "utf8").trim();
    const pid = parseInt(raw, 10);
    if (!isNaN(pid)) {
      try {
        process.kill(pid, 0);
        daemon_running = true;
        daemon_pid = pid;
      } catch {
        /* stale lock — leave daemon_running=false */
      }
    }
  }

  const cfg = loadConfig();
  const pollInterval = cfg.daemon?.poll_interval_sec ?? 300;

  const sources = ["claude", "git", "gmail", "calendar"];
  const watermarksRaw: Record<string, number | null> = {};
  const watermarks: Record<string, string | null> = {};
  for (const s of sources) {
    const ts = getLastPollTs(db, s);
    watermarksRaw[s] = ts;
    watermarks[s] = ts ? fmtLocal(ts) : null;
  }
  const validWatermarks = Object.values(watermarksRaw).filter(
    (v): v is number => v !== null,
  );
  const latest = validWatermarks.length > 0 ? Math.max(...validWatermarks) : null;
  const earliest = validWatermarks.length > 0 ? Math.min(...validWatermarks) : null;
  const next_poll_ts =
    daemon_running && latest !== null ? latest + pollInterval : null;
  const replay_cursor = earliest !== null ? fmtLocal(earliest) : null;

  const dirtyCount = (db
    .query(`SELECT COUNT(*) as n FROM legos WHERE state='dirty'`)
    .get() as { n: number }).n;

  const data: StatusData = {
    daemon_running,
    daemon_pid,
    lockfile: lockfilePath,
    watermarks,
    dirty_count: dirtyCount,
    next_poll_ts,
    replay_cursor,
  };

  const lines: string[] = [];
  lines.push(`daemon: ${daemon_running ? `running (pid ${daemon_pid})` : "not running"}`);
  lines.push(`lockfile: ${lockfilePath}`);
  lines.push(`watermarks:`);
  for (const [s, w] of Object.entries(watermarks)) {
    lines.push(`  ${s.padEnd(9)} ${w ?? "(no watermark)"}`);
  }
  lines.push(`dirty legos: ${dirtyCount}`);
  if (next_poll_ts) lines.push(`next poll: ~${fmtLocal(next_poll_ts)}`);

  return { data, _lines: lines };
}

// =====================
// Snapshot
// =====================

export type SnapshotMode = "text" | "hook-json" | "json";

export interface SnapshotArgs {
  mode?: SnapshotMode;
  maxTokens?: number;
  hookEventName?: string; // only used when mode="hook-json"
}

/**
 * `engram snapshot` — pre-compressed briefing of recent activity for session-
 * start hooks. Three output modes:
 *   - "text"      → renderSnapshotText (default)
 *   - "hook-json" → Claude Code hook envelope with hookSpecificOutput
 *   - "json"      → structured `{ok:true, data: SnapshotData}` envelope
 *
 * The hook event name is taken as a parameter (CLI reads it from stdin
 * payload before calling; the HTTP server takes no hook event). We don't read
 * stdin here — that's a transport concern.
 */
export function handleSnapshot(
  db: Database,
  args: SnapshotArgs = {},
): HandlerResult<SnapshotData> & { _rendered: string } {
  const mode: SnapshotMode = args.mode ?? "text";
  const maxTokens = args.maxTokens ?? 2000;
  const nowTs = nowSeconds();
  const data = buildSnapshotData(db, nowTs);

  let rendered: string;
  if (mode === "hook-json") {
    const hookEventName = args.hookEventName ?? "SessionStart";
    // The session-start injection: HEADER (freshness + doorways + optional
    // pending-review) + the today tree (fallback-to-nearest). buildInjection
    // always carries the affordances, so an unnarrated "today" still orients
    // the agent — no empty-tree special-case here.
    const context = buildInjection(db);
    rendered = renderHookJson(data, { maxTokens }, hookEventName, context);
  } else if (mode === "json") {
    // Structured escape hatch for programmatic consumers (webui, tests):
    // the full SnapshotData envelope. NOT the text injection.
    rendered = JSON.stringify({ ok: true, data }, null, 2);
  } else {
    // Text mode (what a hook captures from stdout): the injection.
    rendered = buildInjection(db);
  }

  return { data, _rendered: rendered };
}

// =====================
// Raw events
// =====================

export interface RawEventsArgs {
  limit?: number;
  source?: string;
  type?: string;
  subject?: string;
  since?: number;
  until?: number;
  asc?: boolean;
  compact?: boolean;
}

export interface CompactRawEventRow {
  id: string;
  ts: number;
  source: string;
  type: string;
  summary: string;
}

/**
 * `engram raw [--source X] [--type Y] [--subject Z] [--since ts] [--until ts]
 *             [--limit N] [--asc] [--compact]` — raw event feed.
 *
 * Default excludes infrastructure events (agent_read, etc.) unless --type
 * explicitly asks for one. --compact returns a one-line-per-event shape
 * (id, ts, source, type, summary) for fast scans.
 *
 * The summary derivation lives in the CLI module today; we accept a derive
 * function so handlers don't need to import CLI-side fmt code.
 */
export function handleRaw(
  db: Database,
  args: RawEventsArgs = {},
  deriveRawSummary?: (r: RawEventRow) => string,
): HandlerResult<RawEventRow[] | CompactRawEventRow[]> & { _rows: RawEventRow[] } {
  const opts: Parameters<typeof getRawEvents>[1] = {};
  if (args.limit !== undefined) opts.limit = args.limit;
  if (args.source) opts.source = args.source;
  if (args.type) {
    opts.type = args.type;
    // explicit --type matches anything (including infrastructure) by intent
    opts.includeInfrastructure = true;
  }
  if (args.subject) opts.subject = args.subject;
  if (args.since !== undefined) opts.since = args.since;
  if (args.until !== undefined) opts.until = args.until;
  if (args.asc) opts.asc = true;
  const rows = getRawEvents(db, opts);
  if (args.compact && deriveRawSummary) {
    const compactRows: CompactRawEventRow[] = rows.map((r) => ({
      id: shortIdOf(r),
      ts: r.ts,
      source: r.source,
      type: r.type,
      summary: deriveRawSummary(r),
    }));
    return { data: compactRows, meta: opts as Record<string, unknown>, _rows: rows };
  }
  return { data: rows, meta: opts as Record<string, unknown>, _rows: rows };
}

// =====================
// Lego deep-dive helper
// =====================

export interface ShowLegoData {
  lego: Lego;
  children: Lego[];
  parent?: Lego;
  prev?: Lego;
  next?: Lego;
  event_ids: string[];
}

/**
 * Gather a lego plus its structural neighbors (children, parent, prev/next
 * peer) and the event_ids in its window. Used by both the CLI's pretty
 * `renderLegoLegacy` and the HTTP server's compact-view renderer —
 * pure data, no printing.
 */
export function showLego(db: Database, lego: Lego): ShowLegoData {
  const children = getChildLegos(db, lego);
  const parent = getParentLego(db, lego);
  const prev = getPrevLego(db, lego);
  const next = getNextLego(db, lego);
  const event_ids = getEventIdsForLego(db, lego);
  const result: ShowLegoData = { lego, children, prev, next, event_ids } as ShowLegoData;
  if (parent) result.parent = parent;
  return result;
}

// =====================
// Skill (PROTOCOL workspace)
// =====================

/**
 * `engram skill` — emit the agent protocol (SKILL.md content) wrapped in the
 * PROTOCOL workspace shell. Workspace handlers return the WorkspaceArgs
 * directly; the CLI calls emitWorkspace on it, HTTP serializes the json form.
 */
export function handleSkill(db: Database): HandlerResult & { workspace: WorkspaceArgs } {
  const sid = deriveSessionId(db);
  const ws: WorkspaceArgs = {
    module: "PROTOCOL",
    session_id: sid,
    breadcrumb: deriveBreadcrumb(db, sid),
    content_str: SKILL_TEXT,
    content_data: { text: SKILL_TEXT },
    actions: [
      { name: "HOME",  hint: "engram",       cmd: "engram" },
      { name: "TODAY", hint: "engram today", cmd: "engram today" },
      { name: "WRITE", hint: "engram decision|observation|report \"text\" (refs auto-captured)", cmd: "engram decision" },
    ],
    alerts: computeAlerts(db),
    reciprocity: deriveReciprocity(db, sid),
  };
  return { workspace: ws };
}

// =====================
// prev / next navigation
// =====================

export interface PrevNextArgs {
  direction: "prev" | "next";
  fromCoord?: string; // explicit anchor; else uses latest week or day
}

export interface PrevNextResult {
  target: Lego;
  anchor: Lego;
  navigated: "prev" | "next";
}

/**
 * `engram prev` / `engram next` — siblings of the current cursor (or an
 * explicit `--from <coord>` anchor). Throws when no anchor exists or when
 * there's no neighbor in that direction.
 */
export function handlePrevNext(
  db: Database,
  args: PrevNextArgs,
): HandlerResult<ShowLegoData> & { _meta: { navigated: string; from: string }; _legoData: ShowLegoData } {
  let anchor: Lego | undefined;
  if (args.fromCoord) {
    anchor = getLego(db, args.fromCoord);
    if (!anchor) throw new HandlerError("NO_LEGO", `no lego at ${args.fromCoord}`);
  } else {
    anchor = getLatestLego(db, "week") ?? getLatestLego(db, "day");
    if (!anchor) throw new HandlerError("NO_LEGOS", "no legos yet.");
  }
  const target = args.direction === "prev" ? getPrevLego(db, anchor) : getNextLego(db, anchor);
  if (!target) {
    throw new HandlerError(
      "NO_NEIGHBOR",
      `no ${args.direction === "prev" ? "earlier" : "later"} ${anchor.grain} lego`,
    );
  }
  const legoData = showLego(db, target);
  return {
    data: legoData,
    _meta: { navigated: args.direction, from: anchor.coord },
    _legoData: legoData,
  };
}

// =====================
// Coord read (W-/D-/S- token resolution + lego lookup with fallback)
// =====================

export interface CoordReadArgs {
  token: string;
}

export interface CoordReadResult {
  legoData: ShowLegoData;
  meta: {
    requested_coord: string;
    resolved_coord: string;
    is_fallback: boolean;
    fallback_note?: string;
  };
  fallback_warning?: string; // human-readable line for TTY warning prefix
}

/**
 * `engram <coord>` — resolve a coord token (or grain alias) to a lego, with
 * fallback-to-latest behavior for nonexistent coords. Returns the showLego
 * data plus meta describing the resolution. Caller (CLI or HTTP) renders.
 *
 * Throws UNKNOWN_TOKEN if the token doesn't parse and isn't a grain alias.
 * Throws NO_LEGOS_FOR_GRAIN when even the fallback has no legos to show.
 */
export function handleCoordRead(
  db: Database,
  args: CoordReadArgs,
): HandlerResult<ShowLegoData> & { _result: CoordReadResult } {
  const token = args.token;
  const resolved = resolveToken(token);
  if (!resolved) {
    // Try grain alias path (engram session/week/day → latest)
    const alias = resolveGrainAlias(token);
    if (alias) {
      const latest = getLatestLego(db, alias);
      if (!latest) {
        throw new HandlerError("NO_LEGOS_FOR_GRAIN", `no ${alias} legos exist. run: engram narrate`);
      }
      const legoData = showLego(db, latest);
      const result: CoordReadResult = {
        legoData,
        meta: {
          requested_coord: token,
          resolved_coord: latest.coord,
          is_fallback: false,
        },
      };
      return { data: legoData, _result: result };
    }
    throw new HandlerError("UNKNOWN_TOKEN", `unknown token: ${token}. try: engram help`);
  }

  // Token resolved → real coord. Try direct lookup, else fall back to latest
  // of that grain with an explanation.
  const lego = getLego(db, resolved.coord);
  if (lego) {
    const legoData = showLego(db, lego);
    const result: CoordReadResult = {
      legoData,
      meta: {
        requested_coord: resolved.coord,
        resolved_coord: lego.coord,
        is_fallback: false,
      },
    };
    return { data: legoData, _result: result };
  }

  const latest = getLatestLego(db, resolved.grain);
  if (!latest) {
    throw new HandlerError(
      "NO_LEGOS_FOR_GRAIN",
      `no ${resolved.grain} legos at all. run a replay first.`,
    );
  }
  // For week coords, detect the non-Sunday-anchored case so the user
  // understands why their input didn't resolve.
  let fallback_note = `(no data for ${resolved.coord} — showing ${latest.coord} instead)`;
  if (resolved.grain === "week") {
    const weekDateStr = resolved.coord.slice(2);
    const [y, mo, d] = weekDateStr.split("-").map(Number);
    if (y && mo && d) {
      const probeMs = Date.UTC(y, mo - 1, d, 12, 0, 0);
      const canonicalWeekCoord = weekCoord(Math.round(probeMs / 1000));
      if (canonicalWeekCoord !== resolved.coord) {
        fallback_note = `W-${weekDateStr} is not a Sunday-anchored week start; showing ${latest.coord} instead (weeks start on Sunday in Israel time).`;
      }
    }
  }
  const legoData = showLego(db, latest);
  const result: CoordReadResult = {
    legoData,
    meta: {
      requested_coord: resolved.coord,
      resolved_coord: latest.coord,
      is_fallback: true,
      fallback_note,
    },
    fallback_warning: `⚠ ${resolved.coord} not in DB — showing latest ${resolved.grain}: ${latest.coord}`,
  };
  return { data: legoData, _result: result };
}

// =====================
// Event drilldown (e<base36> / natural_id token)
// =====================

export interface EventDrilldownResult {
  view: EventDrilldownView;
  workspace: WorkspaceArgs;
}

/**
 * Resolve a token as a short_id (`e85`) or natural_id, returning the rich
 * drilldown view + the EVENT-module workspace. Returns null if the token
 * isn't a known event — caller falls through to coord-read dispatch.
 */
export function handleEventDrilldown(
  db: Database,
  token: string,
):
  | (HandlerResult & { workspace: WorkspaceArgs; _view: EventDrilldownView })
  | null {
  const event =
    getEventByShortId(db, token) ?? getEventByNaturalId(db, token);
  if (!event) return null;
  const view = buildEventDrilldown(event, db);
  const sid = deriveSessionId(db);
  const ws: WorkspaceArgs = {
    module: "EVENT",
    session_id: sid,
    breadcrumb: deriveBreadcrumb(db, sid),
    content_str: "", // CLI fills via prettyEventView; HTTP uses content_data
    content_data: view,
    actions: [
      {
        name: "CONTAINER",
        hint: view.container ? view.container.view : "(no container)",
        cmd: view.container?.view ?? "engram",
      },
      { name: "HOME", hint: "engram", cmd: "engram" },
    ],
    alerts: computeAlerts(db),
    reciprocity: deriveReciprocity(db, sid),
  };
  return { workspace: ws, _view: view };
}

// =====================
// Range read (engram <start>..<end>)
// =====================

export interface RangeArgs {
  startToken: string;
  endToken: string;
}

interface RangeContentData {
  range: { start: number; end: number };
  when: string;
  summary: string;
  content: string;
  children: Array<{ coord: string; summary: string; view: string }>;
  coverage: {
    days_requested: number;
    days_with_legos: number;
    missing_coords: string[];
  };
  shape: { events: number; sources: string };
  cite: string[];
  more: { raw: string };
  next_action?: { name: string; hint: string; cmd: string };
}

/**
 * `engram <start>..<end>` — events in a window plus rolled-up day prose for
 * any narrated days that overlap. Surfaces missing-day-coord gaps so the
 * agent knows when to fall back to raw events.
 *
 * Throws BAD_RANGE_* on parsing errors.
 */
export function handleRange(
  db: Database,
  args: RangeArgs,
): HandlerResult & { workspace: WorkspaceArgs } {
  function parseTok(token: string, endpoint: "start" | "end"): number | null {
    const asInt = parseInt(token, 10);
    if (!isNaN(asInt) && asInt > 1000000000 && String(asInt) === token) return asInt;
    const res = resolveToken(token);
    if (!res) {
      // FORGIVING (2026-06-30): accept engram's own dotted date-coord form (`1.1.2024`,
      // `17.4.2024`, `1.1.2024.3`) that resolveToken doesn't know — this fixes
      // `D.M.YYYY..D.M.YYYY` ranges for ANY day 1-31 (was the BAD_RANGE_START / day>9 failure;
      // the reader naturally writes ranges in the same coord format it reads). Endpoint = the day's range.
      const tc = parseTreeCoord(token);
      if (tc && tc.kind !== "week") {
        const range = dayCoordToTsRange(dayLegoCoord(tc));
        if (range) return endpoint === "start" ? range.start : range.end;
      }
      return null;
    }
    if (res.coord.startsWith("D-")) {
      const range = dayCoordToTsRange(res.coord);
      if (range) return endpoint === "start" ? range.start : range.end;
    }
    if (res.coord.startsWith("W-")) {
      const range = weekCoordToTsRange(res.coord);
      if (range) return endpoint === "start" ? range.start : range.end;
    }
    if (res.coord.startsWith("S-")) {
      const cm = res.coord.match(/^S-(\d+)$/);
      if (cm) {
        const ts = parseInt(cm[1]!, 10);
        return endpoint === "start" ? ts : ts + 3600;
      }
    }
    const l = getLego(db, res.coord);
    if (l) return endpoint === "start" ? l.start_ts : l.end_ts;
    return null;
  }

  const since = parseTok(args.startToken, "start");
  const until = parseTok(args.endToken, "end");
  if (since === null) throw new HandlerError("BAD_RANGE_START", `could not parse start: ${args.startToken}`);
  if (until === null) throw new HandlerError("BAD_RANGE_END", `could not parse end: ${args.endToken}`);
  if (since > until) {
    throw new HandlerError(
      "BAD_RANGE_ORDER",
      `start ${args.startToken} must come before end ${args.endToken}`,
    );
  }

  const events = getRawEventsForDisplay(db, { since, until, limit: 10000 });
  const bySource: Record<string, number> = {};
  for (const e of events) bySource[e.source] = (bySource[e.source] ?? 0) + 1;
  const sourcesStr = Object.entries(bySource)
    .sort((a, b) => b[1] - a[1])
    .map(([s, n]) => `${s} ${n}`)
    .join(" · ");

  const dayLegos = db
    .query(
      `SELECT * FROM legos WHERE grain = 'day' AND end_ts > ? AND start_ts < ? ORDER BY start_ts ASC`,
    )
    .all(since, until) as Array<{ coord: string; summary: string; content: string }>;

  function enumerateDayCoords(start: number, end: number): string[] {
    const coords: string[] = [];
    let cur = start;
    while (cur < end) {
      coords.push(`D-${fmtLocal(cur).slice(0, 10)}`);
      cur += 86400;
    }
    return Array.from(new Set(coords));
  }
  const expectedDays = enumerateDayCoords(since, until);
  const presentCoords = new Set(dayLegos.map((l) => l.coord));
  const missingCoords = expectedDays.filter((c) => !presentCoords.has(c));
  const coverage = {
    days_requested: expectedDays.length,
    days_with_legos: dayLegos.length,
    missing_coords: missingCoords,
  };

  let rangeSummary = "";
  let rangeContent = "";
  let rangeChildren: Array<{ coord: string; summary: string; view: string }> = [];
  if (dayLegos.length > 0) {
    rangeSummary = dayLegos.map((l) => `[${l.coord}] ${l.summary ?? ""}`).join("\n");
    rangeContent = dayLegos.map((l) => `## ${l.coord}\n\n${l.content ?? ""}`).join("\n\n");
    rangeChildren = dayLegos.map((l) => ({
      coord: l.coord,
      summary: l.summary ?? "",
      view: `engram ${l.coord}`,
    }));
  }

  if (missingCoords.length > 0) {
    const note = `NOTE: ${missingCoords.length} of ${expectedDays.length} days have no narrated rollup yet (events exist in raw_events — they'll appear here when the daemon narrates them).`;
    rangeContent = rangeContent ? `${note}\n\n${rangeContent}` : note;
  }

  const content_data: RangeContentData = {
    range: { start: since, end: until },
    when: `${fmtLocal(since)} → ${fmtLocal(until)}`,
    summary: rangeSummary,
    content: rangeContent,
    children: rangeChildren,
    coverage,
    shape: { events: events.length, sources: sourcesStr },
    cite: events.slice(0, 5).map((e) => shortIdOf(e)),
    more: { raw: `engram raw --since ${since} --until ${until} --asc` },
  };
  if (missingCoords.length > 0) {
    content_data.next_action = {
      name: "RAW",
      hint: `engram raw --since ${since} --until ${until} --asc`,
      cmd: `engram raw --since ${since} --until ${until} --asc`,
    };
  }

  const ttyParts: string[] = [`range: ${content_data.when}`];
  if (missingCoords.length > 0) {
    ttyParts.push("", `⚠ ${missingCoords.length} of ${expectedDays.length} days have no narrated rollup yet`);
  }
  if (rangeSummary) ttyParts.push("", "summary:", rangeSummary);
  if (rangeContent) ttyParts.push("", "content:", rangeContent);
  ttyParts.push("", `${content_data.shape.events} events (${sourcesStr})`);
  const ttyContent = ttyParts.join("\n");

  const sid = deriveSessionId(db);
  const ws: WorkspaceArgs = {
    module: "MEMORY",
    session_id: sid,
    breadcrumb: deriveBreadcrumb(db, sid),
    content_str: ttyContent,
    content_data,
    actions: [
      { name: "RAW", hint: content_data.more.raw, cmd: content_data.more.raw },
      { name: "HOME", hint: "engram", cmd: "engram" },
    ],
    alerts: computeAlerts(db),
    reciprocity: deriveReciprocity(db, sid),
  };
  return { workspace: ws };
}

// =====================
// UI aggregate reads
// =====================

export interface WindowArgs {
  start: string;
  end: string;
  grains?: TimeGrain[];
  withSubjects?: boolean;
  withNotes?: boolean;
}

export interface WindowLegoRow {
  coord: string;
  grain: TimeGrain;
  start_ts: number;
  end_ts: number;
  state: Lego["state"];
  summary: string;
  event_count: number;
  subjects: string[];
}

export interface WindowNoteRow {
  id: string;
  type: string;
  summary: string;
  refs: string[];
  ts: number;
}

export interface WindowData {
  range: { start: number; end: number };
  legos: WindowLegoRow[];
  notes: WindowNoteRow[];
}

export interface LifelineArgs {
  subjectId: string;
  start?: string;
  end?: string;
  grains?: TimeGrain[];
}

export interface LifelineData {
  subject: {
    id: string;
    kind: string | null;
    total_events: number;
    lego_count: number;
  };
  legos: Array<{
    coord: string;
    grain: TimeGrain;
    start_ts: number;
    summary: string;
    event_count: number;
  }>;
}

export interface ConvergenceArgs {
  start: string;
  end: string;
  topN?: number;
}

export interface ConvergenceData {
  range: { start: number; end: number };
  pairs: Array<{
    a: string;
    b: string;
    coords: string[];
    weight: number;
  }>;
}

function parseTimeBound(
  db: Database,
  token: string,
  endpoint: "start" | "end",
): number {
  const numeric = Number(token);
  if (Number.isInteger(numeric) && numeric > 0 && String(numeric) === token) {
    return numeric;
  }

  const resolved = resolveToken(token);
  if (!resolved) throw new HandlerError("BAD_TIME", `could not parse time token: ${token}`);

  const lego = getLego(db, resolved.coord);
  if (lego) return endpoint === "start" ? lego.start_ts : lego.end_ts;

  if (resolved.grain === "day") {
    const range = dayCoordToTsRange(resolved.coord);
    if (range) return endpoint === "start" ? range.start : range.end;
  }
  if (resolved.grain === "week") {
    const range = weekCoordToTsRange(resolved.coord);
    if (range) return endpoint === "start" ? range.start : range.end;
  }
  if (resolved.grain === "session") {
    const ts = Number(resolved.coord.slice(2));
    if (Number.isInteger(ts) && ts > 0) {
      const duration = 60 * 60;
      return endpoint === "start" ? ts : ts + duration;
    }
  }

  throw new HandlerError("BAD_TIME", `could not resolve time token: ${token}`);
}

function parseWindowRange(db: Database, startToken: string, endToken: string): { start: number; end: number } {
  const start = parseTimeBound(db, startToken, "start");
  const end = parseTimeBound(db, endToken, "end");
  if (end <= start) {
    throw new HandlerError("BAD_RANGE_ORDER", `end ${endToken} must come after start ${startToken}`);
  }
  return { start, end };
}

function noteSummary(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= 80 ? normalized : `${normalized.slice(0, 77)}...`;
}

export function handleWindow(db: Database, args: WindowArgs): HandlerResult<WindowData> {
  const range = parseWindowRange(db, args.start, args.end);
  const legos = getLegosInRange(db, range.start, range.end, args.grains);
  const withSubjects = args.withSubjects ?? true;
  const withNotes = args.withNotes ?? true;
  const subjectsByCoord = withSubjects
    ? getSubjectsForLegos(db, legos.map((l) => l.coord))
    : new Map<string, string[]>();

  const rows: WindowLegoRow[] = legos.map((lego) => ({
    coord: lego.coord,
    grain: lego.grain as TimeGrain,
    start_ts: lego.start_ts,
    end_ts: lego.end_ts,
    state: lego.state,
    summary: lego.summary ?? "",
    event_count: Number(lego.stats?.events ?? countDisplayableEventsForLego(db, lego)),
    subjects: subjectsByCoord.get(lego.coord) ?? [],
  }));

  const notes: WindowNoteRow[] = withNotes
    ? getNotesInRange(db, range.start, range.end).map((note) => ({
        id: note.id,
        type: note.type,
        summary: noteSummary(note.text),
        refs: note.refs,
        ts: note.ts,
      }))
    : [];

  return {
    data: { range, legos: rows, notes },
    meta: { legos: rows.length, notes: notes.length },
  };
}

export function handleLifeline(db: Database, args: LifelineArgs): HandlerResult<LifelineData> {
  if (!args.subjectId) throw new HandlerError("MISSING_ARG", "subjectId is required");
  const end = args.end ? parseTimeBound(db, args.end, "end") : nowSeconds();
  const start = args.start ? parseTimeBound(db, args.start, "start") : end - 90 * 86400;
  if (end <= start) throw new HandlerError("BAD_RANGE_ORDER", "end must come after start");
  const grains = args.grains && args.grains.length > 0 ? args.grains : ["day", "session"] as TimeGrain[];
  const legos = getLifelineForSubject(db, args.subjectId, start, end, grains);

  const subjectRow = db.query(
    `SELECT es.subject_id AS id, es.subject_kind AS kind, COUNT(DISTINCT es.event_id) AS total_events
     FROM event_subjects es
     JOIN raw_events e ON e.id = es.event_id
     WHERE es.subject_id = ? AND e.${DISPLAYABLE_EVENT_SQL}
     GROUP BY es.subject_id, es.subject_kind
     ORDER BY total_events DESC
     LIMIT 1`,
  ).get(args.subjectId) as { id: string; kind: string; total_events: number } | undefined;
  const legoCountRow = db.query(
    `SELECT COUNT(DISTINCT lego_coord) AS n FROM lego_subjects WHERE subject_id = ?`,
  ).get(args.subjectId) as { n: number };

  return {
    data: {
      subject: {
        id: args.subjectId,
        kind: subjectRow?.kind ?? null,
        total_events: subjectRow?.total_events ?? 0,
        lego_count: legoCountRow.n,
      },
      legos,
    },
    meta: { range: { start, end }, grains },
  };
}

export function handleConvergence(db: Database, args: ConvergenceArgs): HandlerResult<ConvergenceData> {
  const range = parseWindowRange(db, args.start, args.end);
  const topN = args.topN ?? 20;
  const rows = getConvergencesInRange(db, range.start, range.end);
  const grouped = new Map<string, { a: string; b: string; coords: Set<string> }>();

  for (const row of rows) {
    const key = `${row.a}\0${row.b}`;
    const current = grouped.get(key) ?? { a: row.a, b: row.b, coords: new Set<string>() };
    current.coords.add(row.coord);
    grouped.set(key, current);
  }

  const pairs = Array.from(grouped.values())
    .map((pair) => ({
      a: pair.a,
      b: pair.b,
      coords: Array.from(pair.coords),
      weight: pair.coords.size,
    }))
    .sort((a, b) => b.weight - a.weight || a.a.localeCompare(b.a) || a.b.localeCompare(b.b))
    .slice(0, topN);

  return {
    data: { range, pairs },
    meta: { count: pairs.length, topN },
  };
}

// =====================
// Note write (COMPOSE workspace)
// =====================

import { writeNote, type WriteNoteOpts, type WriteNoteResult } from "./write-helpers";

export interface NoteArgs extends WriteNoteOpts {}
export type { WriteNoteResult };

/** Parse "<alias> = <primary> → <display name>" or "<alias> = <primary>". */
function parseAliasText(text: string): { left: string; right: string; name?: string } | null {
  const m = text.match(/^\s*(.+?)\s*=\s*(.+?)\s*(?:→|->)\s*(.+?)\s*$/);
  if (m) return { left: m[1]!, right: m[2]!, name: m[3]! };
  const m2 = text.match(/^\s*(.+?)\s*=\s*(.+?)\s*$/);
  if (m2) return { left: m2[1]!, right: m2[2]! };
  return null;
}

/**
 * `engram <note-verb> "text"` (decision/observation/alias/correction/
 * project/relationship/report) — write a note via writeNote, then build the
 * COMPOSE workspace describing what landed (refs auto-captured, dirtied
 * grain count, warnings).
 *
 * Returns the WorkspaceArgs in the `workspace` field plus the raw
 * WriteNoteResult in `_result` for callers that need the dirtied_coords
 * / natural_id directly.
 */
export function handleNote(
  db: Database,
  sessionId: string,
  args: NoteArgs,
): HandlerResult & { workspace: WorkspaceArgs; _result: WriteNoteResult } {
  let aliasMeta: WriteNoteOpts["aliasMeta"] | undefined;
  if (args.type === "alias") {
    const parsed = parseAliasText(args.text);
    if (parsed) {
      const aliasValue = parsed.left;
      const primary = parsed.right;
      const aliasKind: "email" | "name" = aliasValue.includes("@") ? "email" : "name";

      let scope: "user" | "other" = "other";
      try {
        const cfg = loadConfig();
        const userPrimary = cfg.user.primary?.email;
        if (userPrimary && primary.toLowerCase() === userPrimary.toLowerCase()) {
          scope = "user";
        }
      } catch {
        // config missing — leave scope as "other"
      }

      aliasMeta = {
        scope,
        primary,
        alias_kind: aliasKind,
        alias_value: aliasValue,
        ...(parsed.name ? { display_name: parsed.name } : {}),
      };
    }
  }

  const r = writeNote(db, sessionId, {
    ...args,
    ...(aliasMeta ? { aliasMeta } : {}),
  });

  const contentLines: string[] = [
    `✓ ${args.type} written`,
    `natural_id: ${r.natural_id}`,
    `refs: ${r.refs.join(",") || "(none)"}`,
    `${r.dirtied_count} grain(s) marked dirty by this note`,
  ];
  if (r.refs_source) contentLines.push(`refs_from: ${r.refs_source}`);
  if (r.dirtied_coords.length > 0) {
    contentLines.push(`now_linked_to: ${r.dirtied_coords.join(", ")}`);
  }

  const composeData: Record<string, unknown> = {
    id: r.natural_id,
    kind: args.type,
    text: args.text.trim(),
    refs_captured: r.refs.length,
    ...(r.refs_source_coord ? { refs_from: r.refs_source_coord } : {}),
  };
  if (r.refs.length === 0) {
    composeData.warnings = [
      "no recent read-context — note written without refs. use --ref <id> to link specific events.",
    ];
  }

  // The COMPOSE workspace's session_id field uses deriveSessionId(db) so the
  // ERP shell's session-display matches whatever the breadcrumb shows. With
  // the just-inserted note, deriveSessionId returns this process's sessionId
  // anyway, so they always agree.
  const sid = deriveSessionId(db);
  const ws: WorkspaceArgs = {
    module: "COMPOSE",
    session_id: sid,
    breadcrumb: deriveBreadcrumb(db, sid),
    content_str: contentLines.join("\n"),
    content_data: composeData,
    actions: [
      { name: "NARRATE", hint: "engram narrate (force re-narration now)", cmd: "engram narrate" },
      { name: "HOME",    hint: "engram",                                    cmd: "engram" },
    ],
    alerts: computeAlerts(db),
    reciprocity: deriveReciprocity(db, sid),
  };

  return { workspace: ws, _result: r };
}

// Re-export the Subject type so HTTP layer doesn't need to reach into ../types
export type { Subject };
