// Replay service — owns the tick/session/day/week narration loops.
//
// Extracted from scripts/replay.ts so in-process callers (e.g. the polling
// daemon) can drive the pipeline without shelling out. The script keeps its
// CLI shape; it delegates the heavy lifting here.
//
// Dirty-first budget (Option A): within each grain, dirty legos narrate
// BEFORE clean-unnarrated legos of the same grain. Budget still applies as
// a safety ceiling. Dirty legos that didn't fit the budget are returned
// via ReplayResult.dirty_backlog_remaining so the caller can size the
// next cycle.
//
// dirtyOnly mode skips the raw-event simulation loop entirely and just
// re-narrates dirty legos already in the DB, in grain order.
//
// Narrator override: ReplayOptions.narrate lets tests (and future daemon
// dry-runs) swap the LLM-backed narrator for a deterministic stub without
// mock.module, which has known isolation issues in bun test.

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { renderTimeline } from "../render/timeline";
import type { RenderContext } from "../render/timeline";
import { connectorMap } from "../connectors";
// NOTE: buildNarrateSystemPrompt / buildNarrateUserPrompt (prompt.ts) and callOllama
// are no longer imported here — Phase 3 replaced the session/day/week fallthrough
// with grain-specific prompts. prompt.ts is still used by filter-decide.ts (subject
// narration path); it is not deprecated yet.
// src/narrate/ollama is still used by filter-decide.ts as well.
import { getUserIdentity, loadUserMarkdown } from "../identity";
import { setSimulatedTime, clearSimulatedTime, fmtLocal } from "../clock";
import { closedAtoms } from "../grouper/atom";
import { closedSessions, INACTIVITY_SEC } from "../grouper/session";
import { TICK_SEC } from "../grouper/tick";
import { groupByDay, dayCoordToTsRange } from "../grouper/day";
import { groupByWeek, weekCoordToTsRange } from "../grouper/week";
import {
  PriorContextIndex,
  renderPriorContext,
  unionSubjects,
  subjectKey,
  type PriorEntry,
} from "../context/prior";
import {
  upsertLego,
  getLego,
  getRawEvents,
  getLegoStates,
  getPrevLego,
  getParentLego,
} from "../db";
import { propagateDirtyFromNarration } from "../db/dirty-propagation";
import { narrateAtomGrain } from "../narrate/narrate-atom-grain";
import { parentCoordOf } from "../db/membership";
import { affectsNarration, isActiveEvent } from "../events/predicates";
import type { Event, Lego, Subject, UserIdentity } from "../types";
import { loadConfig } from "../config";
import { CLUSTER_SYSTEM_PROMPT, buildClusterUserPrompt } from "../narrate/cluster-prompt";
import { DAY_SYSTEM_PROMPT, buildDayUserPrompt } from "../narrate/day-prompt";
import { WEEK_SYSTEM_PROMPT, buildWeekUserPrompt } from "../narrate/week-prompt";
import { callOllamaForGrain } from "../narrate/ollama-json";
import { stripGeneratedNoise } from "../narrate/script-sanitize";
import { parseStrictJson, validateHeadline, validateExampleEcho, type LengthBounds, type ValidationFailure } from "../narrate/validate";
// buildRetryFeedback historically lives in atom-prompt.ts (4 narrator callers
// import it from there); the function itself is grain-agnostic — its switch
// on ValidationFailure.kind produces feedback text that works for any grain.
// Importing here so non-atom grains get the same self-correction-with-output
// retry pattern. TODO: relocate to validate.ts as the canonical home.
import { buildRetryFeedback } from "../narrate/atom-prompt";

// ---------------------------------------------------------------------------
// Constants mirrored from scripts/replay.ts (single source now lives here)
// ---------------------------------------------------------------------------

const LOOP_TICK_SEC = 5 * 60;

// Agent keys that are always ubiquitous — not PII, safe to hardcode.
const STATIC_UBIQUITOUS_KEYS = new Set<string>([
  "agent:claude-opus",
  "agent:claude-sonnet",
]);

function buildUbiquitousKeys(): Set<string> {
  const cfg = loadConfig();
  const keys = new Set(STATIC_UBIQUITOUS_KEYS);
  const primaryEmail = cfg.user.primary?.email?.toLowerCase();
  if (primaryEmail) keys.add(`person:${primaryEmail}`);
  const firstName = cfg.user.primary?.name?.split(" ")[0]?.toLowerCase();
  if (firstName) keys.add(`person:${firstName}`);
  // TODO Phase 6+: include email aliases via getUserIdentity(db) when db is threaded here.
  return keys;
}

// Lazily computed so tests that call resetConfigCache() + loadConfig() see
// the correct set without module-level evaluation ordering issues.
let _ubiquitousKeys: Set<string> | null = null;
function getUbiquitousKeys(): Set<string> {
  if (!_ubiquitousKeys) _ubiquitousKeys = buildUbiquitousKeys();
  return _ubiquitousKeys;
}

/** Call after resetConfigCache() in tests that change user.primary. */
export function resetUbiquitousKeysCache(): void {
  _ubiquitousKeys = null;
}

/**
 * Build a PRIOR block for day/week narration so the narrator sees the
 * arc of earlier same-grain periods. Format:
 *   - every earlier period (oldest-first), summary only
 *   - immediately previous period: full content
 *
 * The narrator uses this to surface "continuing threads" — topics named
 * in earlier periods that recur in the current TIMELINE. Without it,
 * cross-period topics (e.g., LJM/Raptor across multiple weeks) get
 * dropped from week summaries when they're not the most prominent
 * activity in any single week, which breaks topic continuity for
 * agents asking cross-period questions.
 *
 * Returns "" when there are no earlier periods (first day/week of corpus).
 */
function buildPriorTextFromHistory(
  db: Database,
  grain: "day" | "week",
  currentStartTs: number,
): string {
  const earlier = db
    .query(
      `SELECT coord, content, summary FROM legos
       WHERE grain = ? AND start_ts < ? AND state = 'done'
       ORDER BY start_ts ASC`,
    )
    .all(grain, currentStartTs) as Array<{
    coord: string;
    content: string;
    summary: string;
  }>;
  if (earlier.length === 0) return "";

  const last = earlier[earlier.length - 1]!;
  const before = earlier.slice(0, -1);
  const lines: string[] = [];

  if (before.length > 0) {
    lines.push(`Earlier ${grain}s (oldest-first, summaries only):`);
    for (const e of before) {
      lines.push(`- ${e.coord}: ${e.summary}`);
    }
    lines.push("");
  }
  lines.push(`Previous ${grain} ${last.coord} (full content):`);
  lines.push(last.content);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type Grain = "atom" | "session" | "day" | "week";

export interface NarrateRequest {
  grain: Grain | "subject";
  coord: string;
  timeline: string;
  priorText: string;
  identity?: UserIdentity;
  userContext?: string;
}

export interface NarrateResponse {
  summary: string;
  content: string;
  ok: boolean;
  raw: string;
  elapsedMs: number;
}

export type NarrateFn = (req: NarrateRequest) => Promise<NarrateResponse>;

export interface ReplayOptions {
  /** Stop processing events past this unix-seconds ts. */
  until: number;
  /** Events already present in raw_events; service should not insert new rows. */
  events: Event[];
  /**
   * Skip the raw-event simulation loop entirely. Re-narrate dirty legos
   * already in the DB, ordered by grain (tick → session → day → week)
   * and ts ASC. Budget ceilings still apply.
   */
  dirtyOnly?: boolean;
  /**
   * Whether the caller already persisted raw events. Mirrors scripts/replay.ts
   * --from-db: when true, the service skips insertEvent() and trusts the DB.
   */
  fromDb?: boolean;
  /** Inject a deterministic narrator — skips any real ollama call. */
  narrate?: NarrateFn;
  /**
   * Override the atom-grain Ollama call. Tests inject this to stub out the
   * real Hermes call without mock.module. Mirrors the narrate override pattern
   * used for tick/session/day/week narration.
   */
  narrateAtomOverride?: import("../narrate/narrate-atom-grain").NarrateAtomGrainOpts["callOllamaOverride"];
  /**
   * Optional window scope. When set, events with ts < since are filtered out
   * before any narration; dirty-backlog queries scope `legos.start_ts >= since`.
   * Strict cutoff — a session/day whose start_ts is before `since` stays
   * dirty/unnarrated for that side of the boundary. Used by
   * `engram daemon --catchup N` to bound catchup to the last N days instead
   * of walking all of history.
   */
  since?: number;
  /** Per-grain budget caps. Match scripts/replay.ts defaults. */
  maxAtomNarrations?: number;
  maxSessionRollups?: number;
  maxDayNarrations?: number;
  maxWeekNarrations?: number;
  /** Optional logger — defaults to console.log. Pass noop for silent. */
  log?: (msg: string) => void;
  /** Optional markdown output dir (scripts/replay.ts wires this). */
  outputDir?: string;
  /** Optional insertEvent hook — scripts/replay.ts uses it for fixture runs. */
  insertEvent?: (e: Event) => void;
}

export interface ReplayResult {
  events_processed: number;
  atoms_narrated: number;
  sessions_narrated: number;
  days_narrated: number;
  weeks_narrated: number;
  /** Dirty legos that hit the budget ceiling and were not re-narrated. */
  dirty_backlog_remaining: number;
}

// ---------------------------------------------------------------------------
// Internal helpers (previously inline in scripts/replay.ts)
// ---------------------------------------------------------------------------

function filterSubjectsForLookup(subjects: Subject[]): Subject[] {
  return subjects.filter((s) => !getUbiquitousKeys().has(subjectKey(s)));
}

type ChildLegoRow = {
  coord: string;
  start_ts: number;
  end_ts: number;
  content: string;
  summary: string;
  subjects: string | null; // JSON-serialized array
};

// Reads persisted lego content from the DB and produces synthetic
// `<grain>_narrated` events the engram renderer knows how to format with
// [atom]/[tick]/[session]/[day] prefixes. Used by every rollup level to
// compress child narrations into the parent timeline instead of re-rendering
// every raw event (which blows out the LLM context).
// Uses `r.end_ts` for ts to match the session→day / day→week rollup convention.
function legosToSyntheticEvents(
  grain: "atom" | "session" | "day",
  rows: ChildLegoRow[],
): Event[] {
  return rows.map((r) => {
    let subjects: Subject[] = [];
    if (r.subjects) {
      try {
        subjects = JSON.parse(r.subjects);
      } catch {
        // Malformed subjects JSON must not crash the whole grain pass.
        subjects = [];
      }
    }
    return {
      ts: r.end_ts,
      source: "engram",
      type: `${grain}_narrated`,
      active: false,
      payload: {
        coord: r.coord,
        // No-empty-legos (2026-05-26): callers MUST pre-filter rows to
        // state='done' with non-empty content (see buildTimelineForGrain).
        // The old `(unnarrated · ...)` fallback was a stub that polluted
        // parent timelines; instead, empty/dirty/pending children are
        // excluded entirely. If you see an empty content here, the caller
        // is bypassing the filter — that's a bug, not a render fallback.
        content: r.content ?? "",
        summary: r.summary ?? "",
      },
      subjects,
    } as Event;
  });
}

function sourcePointers(events: Event[]): { files: string[]; uuids: string[] } {
  const files = new Set<string>();
  const uuids: string[] = [];
  for (const e of events) {
    const sf = (e.payload as any).source_file as string | undefined;
    if (sf) files.add(sf);
    const u = (e.payload as any).uuid as string | undefined;
    if (u) uuids.push(u);
  }
  return { files: [...files], uuids };
}

// ---------------------------------------------------------------------------
// Length bounds per non-atom grain (advisory — Phase 4 will tighten).
// Numbers are deliberately permissive initial guesses; first corpus runs
// will inform calibration. TODO Phase 4 tuning: tighten advisory → failure
// once bounds are calibrated empirically.
// ---------------------------------------------------------------------------

const GRAIN_LENGTH_BOUNDS: Record<Exclude<Grain, "atom" | "subject">, LengthBounds> = {
  session: { summaryMax: 800,  totalMax: 3000 },
  day:     { summaryMax: 1500, totalMax: 6000 },
  week:    { summaryMax: 2000, totalMax: 8000 },
};

/**
 * Count the number of `#N ` prefixed items in a rendered timeline string.
 * Each item line starts with `#N ` (cite prefix). Used to derive itemCount
 * for non-atom validateInlineCites calls.
 */
function countItems(timeline: string): number {
  return (timeline.match(/^#\d+ /gm) ?? []).length;
}

/** Default narrator — calls ollama. Swappable via ReplayOptions.narrate.
 *  Exported in Phase 8 so the new orchestrator's narrator-wrapper can reuse
 *  the proven tick/session/day/week narration loop without forking it. */
export async function defaultNarrate(req: NarrateRequest): Promise<NarrateResponse> {
  if (req.grain === "atom") {
    throw new Error("defaultNarrate: atom grain is handled in replay()'s atom pass, not via the narrate dispatcher");
  }
  let system: string;
  let user: string;
  switch (req.grain) {
    case "session":
      // Sessions narrate via the unified CLUSTER prompt (handles any cluster
      // depth — atoms-as-children OR sub-clusters-as-children). The legacy
      // SESSION_* prompt + tick-grain dispatch were removed in Phase 8 of the
      // V7 migration.
      system = CLUSTER_SYSTEM_PROMPT;
      user = buildClusterUserPrompt({
        user: req.userContext,
        items: req.timeline,
        context: req.priorText || undefined,
      });
      break;
    case "day":
      system = DAY_SYSTEM_PROMPT;
      user = buildDayUserPrompt({
        user: req.userContext,
        items: req.timeline,
        context: req.priorText || undefined,
      });
      break;
    case "week":
      system = WEEK_SYSTEM_PROMPT;
      user = buildWeekUserPrompt({
        user: req.userContext,
        items: req.timeline,
        context: req.priorText || undefined,
      });
      break;
    case "subject":
      throw new Error("defaultNarrate: subject grain not yet covered by fractal-grain refactor");
    default: {
      // TypeScript exhaustiveness check — any unhandled Grain variant is a compile error.
      const _exhaustive: never = req.grain;
      throw new Error(`defaultNarrate: unreachable — unhandled grain ${String(_exhaustive)}`);
    }
  }
  const t0 = Date.now();
  // Retry loop — mirrors the narrate-atom-grain.ts pattern. Two trigger
  // classes:
  //   (a) parseStrictJson failure  → always retry (previously hard-failed)
  //   (b) cite-format/missing/range failure → retry; coverage isn't asked of
  //       non-atom grains (requireCoverage:false), so it won't fire here.
  // After MAX_RETRIES, accept the last parsed output rather than dropping the
  // narration — a slightly malformed cite is better than a permanently dirty
  // lego that re-enters the cycle and burns the same budget again. Length
  // bounds stay advisory (logs only) per the existing Phase 4 TODO.
  const MAX_RETRIES = 3;
  let attempts = 0;
  let userToUse = user;
  const itemCount = countItems(req.timeline);
  const bounds = GRAIN_LENGTH_BOUNDS[req.grain];
  while (true) {
    const callT0 = Date.now();
    const outcome = await callOllamaForGrain(system, userToUse, { traceCtx: { coord: req.coord, grain: req.grain } });
    if (!outcome.ok) {
      return { summary: "", content: "", ok: false, raw: "", elapsedMs: Date.now() - t0 };
    }
    // Debug: log token throughput metrics. promptEvalCount = input tokens,
    // evalCount = output tokens. ms is end-to-end (includes network + parse).
    {
      const callMs = Date.now() - callT0;
      const m = outcome.result;
      const tps = m.evalCount && callMs ? ((m.evalCount / (callMs / 1000))).toFixed(1) : "?";
      console.log(`  [${req.grain}] ollama metrics: input=${m.promptEvalCount}tok output=${m.evalCount}tok wall=${(callMs/1000).toFixed(1)}s throughput=${tps}tok/s (load=${m.loadDurationMs}ms)`);
    }
    const parsed = parseStrictJson(outcome.result.raw, { grain: req.grain });
    if (!parsed.ok) {
      attempts++;
      if (attempts > MAX_RETRIES) {
        console.log(`  [${req.grain}] parse failed after ${attempts} attempts (${parsed.failure.kind}); giving up — lego stays dirty`);
        return { summary: "", content: "", ok: false, raw: outcome.result.raw, elapsedMs: Date.now() - t0 };
      }
      console.log(`  [${req.grain}] parse failed (${parsed.failure.kind}) — retry ${attempts}/${MAX_RETRIES}`);
      userToUse = user + "\n\n" + buildRetryFeedback(parsed.failure);
      continue;
    }
    // Headline contract (Task 2.5). A container's BODY is the DETERMINISTIC
    // child-headline list we fed in as `req.timeline` — the LLM produced ONLY
    // {summary, cite?}. Validate the headline (summary non-empty; cite, when
    // present, in range via validateHeadline). NO length cap, NO coverage:
    // the body is mechanical now, so the old sentence-coverage gates are gone.
    // X1: strip generated CJK + control sentinels from the container summary
    // (atoms go through sanitizeNarration; containers narrate here, so apply it
    // before validation/return). Never legit in this data — copied Hebrew/
    // Cyrillic names are outside the CJK ranges and survive untouched.
    parsed.narration.summary = stripGeneratedNoise(parsed.narration.summary).text;
    const hv = validateHeadline(parsed.narration, itemCount);
    // Example-echo gate (2026-08-07): a shape-valid headline can still be the
    // prompt example's placeholder slots verbatim ("<actor-a> studied
    // <topic-1>…") — 100% information loss at this layer. Same retry-with-
    // feedback treatment as any other validation failure; the timeline is the
    // source, so slot-shaped tokens genuinely copied from children never flag.
    const echo = hv.ok
      ? validateExampleEcho(parsed.narration.summary, req.timeline)
      : ({ ok: true } as const);
    if (hv.ok && echo.ok) {
      return {
        summary: parsed.narration.summary,
        content: req.timeline,
        ok: true,
        raw: outcome.result.raw,
        elapsedMs: Date.now() - t0,
      };
    }
    const vFailure = !hv.ok ? hv.failure : (echo as { ok: false; failure: ValidationFailure }).failure;
    attempts++;
    console.log(`  [${req.grain}] headline validation failed (${vFailure.kind}) — retry ${attempts}/${MAX_RETRIES}`);
    if (attempts > MAX_RETRIES) {
      // Accept-after-MAX (better-than-permanently-dirty, renew-locks §5.6).
      console.log(`  [${req.grain}] headline validation: ${attempts} attempts exhausted — accepting output`);
      return {
        summary: parsed.narration.summary,
        content: req.timeline,
        ok: true,
        raw: outcome.result.raw,
        elapsedMs: Date.now() - t0,
      };
    }
    userToUse = user + "\n\n" + buildRetryFeedback(vFailure);
  }
}

function writeMarkdown(path: string, body: string) {
  writeFileSync(path, body);
}

// ---------------------------------------------------------------------------
// Dirty-only path: re-narrate dirty legos directly from DB, grain-ordered.
//
// Production narration path used by the reactive poller (scripts/daemon.ts).
// For each dirty lego:
//   1. Rebuild timeline from raw_events in [start_ts, end_ts] — the persisted
//      row.timeline is stale the moment new events land. The 5k cap guards
//      pathological windows; a hit emits a warn log so operators can tune.
//   2. Compose priorText for tick/session from getPrevLego + getParentLego.
//      Day/week pass "" to match the full-walk runDay/WeekPass behavior.
//   3. Call propagateDirtyFromNarration after each narrate so session→day
//      and day→week cascades fire — ticks and weeks are no-ops (the function
//      internally returns early when there's no structural parent).
//
// Error handling is unchanged (at-least-once): on throw, log + leave lego
// dirty; next cycle picks it up. 180s LLM timeout at narrate/ollama.ts:16
// prevents hangs.
// ---------------------------------------------------------------------------

const TIMELINE_EVENT_CAP = 5000;

// Dispatcher used by replayDirtyOnly to build a grain-appropriate timeline.
// Mirrors the forward-walk fractal compression:
//   tick   → raw events (leaf grain, unchanged)
//   session→ tick legos rolled up as tick_narrated synthetics
//   day    → session legos + passive rollup (mirrors forward-walk:766)
//   week   → day legos rolled up as day_narrated synthetics
// Without this, every dirty session/day/week re-reads thousands of raw events
// → 100K+ token timelines → over the LLM context limit → narration fails.
export function buildTimelineForGrain(
  db: Database,
  lego: { coord: string; grain: Grain; start_ts: number; end_ts: number; stats?: Record<string, unknown> },
  renderCtx: RenderContext,
): string {
  if (lego.grain === "atom") {
    // Atom: raw events filtered by stored event_ids, then range-windowed.
    //
    // WHY the event_ids filter is required:
    // Fetching only by [start_ts, end_ts] would silently pull events from
    // other atoms that happen to share the same time window (e.g. overlapping
    // claude sessions or concurrent email threads). The event_ids set was
    // computed during atom grouping and is the authoritative membership list.
    // Filtering by id is the only safe path — without it, the timeline the
    // narrator sees diverges from the events it was trained to cite, causing
    // cite-range validation failures on re-narration.
    //
    // Coexistence with cascadeDirty delete-and-re-detect from Task 1.3:
    // If a future task re-detects atoms and changes event_ids, it should
    // delete the stale lego row (or mark it dirty) and re-run narration.
    // buildTimelineForGrain always reads the current lego.stats.event_ids,
    // so a fresh lego after re-detection will see the correct event set.
    const eventIds = (lego.stats as { event_ids?: number[] } | undefined)?.event_ids ?? [];
    const idSet = new Set<number>(eventIds);
    const rawRows = getRawEvents(db, {
      since: lego.start_ts,
      until: lego.end_ts,
      asc: true,
      limit: TIMELINE_EVENT_CAP,
    });
    const events: Event[] = rawRows
      .filter((r) => idSet.has(r.id))  // REQUIRED — see comment above
      .map((r) => ({
        id: r.id,
        ts: r.ts,
        source: r.source,
        type: r.type,
        payload: r.payload,
        subjects: r.subjects,
        references: r.references,
      }));
    return renderTimeline(events, lego.start_ts, renderCtx, { numberItems: true });
  }

  if (lego.grain === "session") {
    // Atoms-only (post-Phase-8). Tick grain removed; sessions compress their
    // child atoms directly via legosToSyntheticEvents("atom", rows).
    // NO-EMPTY-LEGOS filter (2026-05-26): only state='done' with non-empty content.
    const atomRows = db
      .query(
        `SELECT coord, start_ts, end_ts, content, summary, subjects
           FROM legos
          WHERE grain='atom' AND start_ts >= ? AND start_ts < ?
            AND state='done' AND content IS NOT NULL AND content != ''
          ORDER BY start_ts ASC`,
      )
      .all(lego.start_ts, lego.end_ts) as ChildLegoRow[];
    const events = legosToSyntheticEvents("atom", atomRows);
    return renderTimeline(events, lego.start_ts, renderCtx, { numberItems: true });
  }

  if (lego.grain === "day") {
    // 2-kind interleave: sessions + loose atoms (tick grain removed Phase 8).
    // See no-empty-legos filter comment above.
    const sessionRows = db
      .query(
        `SELECT coord, start_ts, end_ts, content, summary, subjects
           FROM legos
          WHERE grain='session' AND start_ts >= ? AND start_ts < ?
            AND state='done' AND content IS NOT NULL AND content != ''
          ORDER BY start_ts ASC`,
      )
      .all(lego.start_ts, lego.end_ts) as ChildLegoRow[];
    const atomRows = db
      .query(
        `SELECT coord, start_ts, end_ts, content, summary, subjects
           FROM legos
          WHERE grain='atom' AND start_ts >= ? AND start_ts < ?
            AND state='done' AND content IS NOT NULL AND content != ''
          ORDER BY start_ts ASC`,
      )
      .all(lego.start_ts, lego.end_ts) as ChildLegoRow[];
    const sessRanges = sessionRows.map((r) => [r.start_ts, r.end_ts] as const);
    const isCovered = (ts: number, ranges: readonly (readonly [number, number])[]) =>
      ranges.some(([s, e]) => ts >= s && ts < e);
    // Loose atoms = atoms not in any session range.
    const looseAtoms = atomRows.filter((r) => !isCovered(r.start_ts, sessRanges));
    const merged = [
      ...legosToSyntheticEvents("session", sessionRows),
      ...legosToSyntheticEvents("atom", looseAtoms),
    ].sort((a, b) => a.ts - b.ts);
    return renderTimeline(merged, lego.start_ts, renderCtx, { numberItems: true });
  }

  if (lego.grain === "week") {
    // See no-empty-legos filter comment in tick branch above.
    const dayRows = db
      .query(
        `SELECT coord, start_ts, end_ts, content, summary, subjects
           FROM legos
          WHERE grain='day' AND start_ts >= ? AND start_ts < ?
            AND state='done' AND content IS NOT NULL AND content != ''
          ORDER BY start_ts ASC`,
      )
      .all(lego.start_ts, lego.end_ts) as ChildLegoRow[];
    const events = legosToSyntheticEvents("day", dayRows);
    return renderTimeline(events, lego.start_ts, renderCtx, { numberItems: true });
  }

  throw new Error(`buildTimelineForGrain: unknown grain ${lego.grain}`);
}

function buildPriorTextFromNeighbors(db: Database, lego: Lego): string {
  // Day/week priorText matches the full-walk runDayPass/runWeekPass behavior
  // (empty). Keeping the two paths in sync lets us A/B-diff narrations
  // cleanly when we flip the daemon over to the reactive path.
  if (lego.grain === "day" || lego.grain === "week") return "";

  const sections: string[] = [];
  const prev = getPrevLego(db, lego);
  if (prev && (prev.summary ?? "").trim().length > 0) {
    sections.push(`prev ${prev.grain}: ${prev.summary}`);
  }
  const parent = getParentLego(db, lego);
  if (parent && (parent.summary ?? "").trim().length > 0) {
    sections.push(`parent ${parent.grain}: ${parent.summary}`);
  }
  return sections.join("\n\n");
}

// Dirty-only atom re-narration helper. Walks dirty atom legos in start_ts order,
// reads event_ids from legos.stats (stored by narrateAtomGrain), re-fetches raw
// events via getRawEvents filtered to the stored id set, then calls narrateAtomGrain.
// Failures leave the lego dirty so the next cycle retries. Scoped to scopeCoords
// when provided (same filter semantics as the main processGrain loop).
async function processAtomGrain(
  db: Database,
  budget: number,
  scopeCoords: Set<string> | undefined,
  since: number | undefined,
  log: (s: string) => void,
  identity: import("../types").UserIdentity | undefined,
): Promise<number> {
  const allRows = db
    .query(
      `SELECT coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary
         FROM legos WHERE grain = 'atom' AND state = 'dirty' AND start_ts >= ?
         ORDER BY start_ts ASC`,
    )
    .all(since ?? 0) as any[];
  const rows = scopeCoords
    ? allRows.filter((r) => scopeCoords.has(r.coord))
    : allRows;
  let narrated = 0;
  if (rows.length > 0) log(`\n[atom] processing ${rows.length} dirty`);
  for (const row of rows) {
    if (narrated >= budget) continue;
    const stats = JSON.parse(row.stats ?? "{}") as {
      source?: string;
      scope_key?: string | null;
      event_ids?: number[];
      voice?: "active" | "passive";
    };
    const eventIds: number[] = stats.event_ids ?? [];
    if (eventIds.length === 0) {
      log(`  [atom] ${row.coord} — no event_ids in stats; skipping`);
      continue;
    }
    // Re-fetch raw events in the stored time window, then filter to the exact id set.
    const idSet = new Set<number>(eventIds);
    const rawRows = getRawEvents(db, {
      since: row.start_ts,
      until: row.end_ts,
      asc: true,
      limit: TIMELINE_EVENT_CAP,
    });
    const atomEvents = rawRows
      .filter((r) => idSet.has(r.id))
      .map((r) => ({
        id: r.id,
        ts: r.ts,
        source: r.source,
        type: r.type,
        payload: r.payload,
        subjects: r.subjects,
        references: r.references,
        active: r.active,
      })) as import("../types").Event[];

    if (atomEvents.length === 0) {
      log(`  [atom] ${row.coord} — events not found in DB; skipping`);
      continue;
    }

    const atom: import("../types").Atom = {
      coord: row.coord,
      source: stats.source ?? "unknown",
      scope_key: stats.scope_key ?? null,
      start_ts: row.start_ts,
      end_ts: row.end_ts,
      event_ids: eventIds,
      voice: stats.voice ?? "passive",
      state: "closed",
    };

    log(`  [atom] ${row.coord}`);
    try {
      const r = await narrateAtomGrain(db, atom, atomEvents, {
        user: identity,
      });
      if (r.ok) {
        narrated += 1;
      } else {
        log(`  narration FAILED (atom ${row.coord}): ${r.failureKind}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`  narration FAILED (atom ${row.coord}): ${msg}`);
    }
  }
  if (narrated > 0) log(`[atom] narrated ${narrated}/${rows.length}`);
  return narrated;
}

export async function replayDirtyOnly(
  db: Database,
  narrate: NarrateFn,
  opts: Required<Pick<ReplayOptions, "maxAtomNarrations" | "maxSessionRollups" | "maxDayNarrations" | "maxWeekNarrations">> & Pick<ReplayOptions, "since">,
  log: (s: string) => void,
  /**
   * Optional scope filter. When provided, only legos whose coord is in this
   * set are eligible for narration. Other dirty legos in the DB stay dirty —
   * this is the cornerstone of `filter-decide`'s scoped cascade: hiding a
   * sender should only re-narrate the affected chain, not chomp through the
   * entire backlog. When absent, behaves as before (sweep all dirty).
   */
  scopeCoords?: Set<string>,
): Promise<ReplayResult> {
  const identity = getUserIdentity(db) ?? undefined;
  const userContext = loadUserMarkdown(db) ?? undefined;
  const renderCtx: RenderContext = identity ? { user: identity } : {};

  const counts = { atoms: 0, sessions: 0, days: 0, weeks: 0 };

  const processGrain = async (grain: Grain, budget: number) => {
    if (grain === "atom") {
      return processAtomGrain(db, budget, scopeCoords, opts.since, log, identity);
    }
    const allRows = db
      .query(
        `SELECT coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary
         FROM legos WHERE grain = ? AND state = 'dirty' AND start_ts >= ?
         ORDER BY start_ts ASC`,
      )
      .all(grain, opts.since ?? 0) as any[];
    const rows = scopeCoords
      ? allRows.filter((r) => scopeCoords.has(r.coord))
      : allRows;
    let narrated = 0;
    if (rows.length > 0) log(`\n[${grain}] processing ${rows.length} dirty`);
    for (const row of rows) {
      if (narrated >= budget) continue;
      const lego: Lego = {
        coord: row.coord,
        grain: row.grain,
        start_ts: row.start_ts,
        end_ts: row.end_ts,
        state: row.state,
        stats: JSON.parse(row.stats ?? "{}"),
        subjects: JSON.parse(row.subjects ?? "[]"),
        timeline: row.timeline ?? "",
        content: row.content ?? "",
        summary: row.summary ?? "",
      };

      // Rebuild timeline using grain-appropriate fractal compression. Each
      // layer rolls up its children rather than re-reading raw events at
      // every grain — without this, days reach 110K+ tokens and fail to
      // narrate (over the LLM context limit). row.timeline is stale the
      // moment new events land; trusting it would re-narrate the same text
      // forever.
      // Use the loop's narrowed `grain` (Grain) rather than `lego.grain` which
      // includes `"subject"` and would fail the dispatcher's exhaustiveness check.
      const timeline = buildTimelineForGrain(
        db,
        { coord: lego.coord, grain, start_ts: lego.start_ts, end_ts: lego.end_ts },
        renderCtx,
      );
      const priorText = buildPriorTextFromNeighbors(db, lego);

      log(`  [${grain}] ${lego.coord}`);
      const t0 = Date.now();
      try {
        const r = await narrate({
          // Use the loop's narrowed `grain` (the local Grain union) rather than
          // `lego.grain` (which still includes the removed "tick" plus
          // "subject" from the shared Lego type and trips the dispatcher's
          // exhaustiveness check).
          grain,
          coord: lego.coord,
          timeline,
          priorText,
          identity,
          userContext,
        });
        narrated += 1;
        upsertLego(db, {
          ...lego,
          state: "done",
          timeline,
          content: r.content,
          summary: r.summary,
        });
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        log(`    narrated (${secs}s) :: ${r.summary.slice(0, 100)}`);
        // Unconditional for all 4 grains. tick + week are no-ops inside
        // propagateDirtyFromNarration (parentCoordOf returns undefined);
        // session → day and day → week are the real cascade points.
        propagateDirtyFromNarration(db, { grain: lego.grain, start_ts: lego.start_ts }, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  narration FAILED (${grain} ${lego.coord}): ${msg}`);
      }
    }
    if (narrated > 0) log(`[${grain}] narrated ${narrated}/${rows.length}`);
    return narrated;
  };

  counts.atoms = await processGrain("atom", opts.maxAtomNarrations);
  counts.sessions = await processGrain("session", opts.maxSessionRollups);
  counts.days = await processGrain("day", opts.maxDayNarrations);
  counts.weeks = await processGrain("week", opts.maxWeekNarrations);

  return {
    events_processed: 0,
    atoms_narrated: counts.atoms,
    sessions_narrated: counts.sessions,
    days_narrated: counts.days,
    weeks_narrated: counts.weeks,
    dirty_backlog_remaining: countDirtyBacklog(db),
  };
}

// ---------------------------------------------------------------------------
// runCascade — iterate replayDirtyOnly until the dirty backlog is empty.
//
// Single-pass `replayDirtyOnly` handles tick → session → day → week in order
// for the legos currently in state='dirty'. As each grain narrates, it bubbles
// dirty upward to its parent via `propagateDirtyFromNarration`. So one full
// pass narrates everything that was dirty entering the pass — but new dirty
// rows surfaced by narration require another iteration to flush.
//
// This loop is the same shape as scripts/cascade-dirty.ts (which is now a
// thin CLI wrapper that calls this function). It exits when:
//   - dirty backlog reaches 0 (success), or
//   - an iteration makes zero progress (defensive guard; would loop forever
//     otherwise if a lego repeatedly fails to narrate).
//
// Per-lego progress is streamed to onLegoProgress so callers can render a
// "tick 1/153 (5.3s)" UI without hard-coupling to this module's log shape.
// ---------------------------------------------------------------------------

export interface RunCascadeOptions {
  maxAtomNarrations?: number;
  maxSessionRollups?: number;
  maxDayNarrations?: number;
  maxWeekNarrations?: number;
  /** Per-iteration cap so a runaway DB doesn't pin the CLI forever. */
  maxIterations?: number;
  /**
   * Per-lego callback after every narration. Lets the CLI stream "[tick
   * 1/153] T-... (5.3s)" without binding to log()'s line format.
   */
  onLegoProgress?: (info: {
    grain: Grain;
    coord: string;
    index: number;
    total: number;
    elapsedMs: number;
  }) => void;
  /** Optional raw log sink — defaults to console.log. */
  log?: (s: string) => void;
  /**
   * Scope the cascade to a specific chain. Only `initialDayCoords` and their
   * propagated parents (containing week) are eligible for re-narration.
   * Unrelated dirty legos in the DB are LEFT ALONE — that's the cornerstone
   * of filter-decide: hiding a sender re-narrates only what was affected,
   * not the entire backlog. Pre-existing dirty rows stay dirty so the
   * daemon or `scripts/cascade-dirty.ts` can pick them up later.
   *
   * When absent, runCascade keeps the global-sweep behavior used by
   * scripts/cascade-dirty.ts.
   */
  scope?: { initialDayCoords: string[] };
}

export interface RunCascadeResult {
  atoms_narrated: number;
  sessions_narrated: number;
  days_narrated: number;
  weeks_narrated: number;
  duration_seconds: number;
  iterations: number;
  dirty_backlog_remaining: number;
}

export async function runCascade(
  db: Database,
  narrate: NarrateFn,
  options: RunCascadeOptions = {},
): Promise<RunCascadeResult> {
  const startMs = Date.now();
  const log = options.log ?? ((s: string) => console.log(s));
  const maxIterations = options.maxIterations ?? 50;
  // Iteration budgets default generous so a single filter-decide invocation
  // can clear hundreds of ticks; cascade-dirty.ts has used these values for
  // months.
  const budgets = {
    maxAtomNarrations: options.maxAtomNarrations ?? 10_000,
    maxSessionRollups: options.maxSessionRollups ?? 1_000,
    maxDayNarrations: options.maxDayNarrations ?? 500,
    maxWeekNarrations: options.maxWeekNarrations ?? 100,
  };

  // Scope set: when caller passes scope, only these coords (plus parents
  // discovered as they propagate) are eligible for re-narration. Built once
  // up front from initialDayCoords; grown after each narration via
  // parentCoordForScope (mirrors propagateDirtyFromNarration's week-
  // lookup rule). When undefined, replayDirtyOnly sweeps globally.
  const scopeCoords: Set<string> | undefined = options.scope
    ? new Set(options.scope.initialDayCoords)
    : undefined;

  // Per-lego progress overlay: wrap the caller's narrate fn so we can emit
  // onLegoProgress and a "(elapsed) summary" log line per lego without
  // forking replayDirtyOnly. We can't see the index/total from inside the
  // wrapper alone, so we pre-count dirty per grain on each iteration.
  let progressCounters = { session: 0, day: 0, week: 0 };
  let progressTotals = { session: 0, day: 0, week: 0 };
  const wrappedNarrate: NarrateFn = async (req) => {
    const t0 = Date.now();
    const res = await narrate(req);
    const grain = req.grain as Grain;
    if (grain === "session" || grain === "day" || grain === "week") {
      progressCounters[grain] += 1;
      options.onLegoProgress?.({
        grain,
        coord: req.coord,
        index: progressCounters[grain],
        total: progressTotals[grain],
        elapsedMs: Date.now() - t0,
      });
      // Grow scope to include the parent that propagateDirtyFromNarration
      // will mark dirty when control returns to replayDirtyOnly. Without
      // this the scoped cascade stops at the tick layer because the freshly-
      // dirtied session isn't in the scope set and replayDirtyOnly filters
      // it out on the session pass.
      if (scopeCoords) {
        const lego = lookupLegoStartTs(db, req.coord);
        if (lego) {
          const parent = parentCoordForScope(db, grain, lego.start_ts);
          if (parent) scopeCoords.add(parent);
        }
      }
    }
    return res;
  };

  const totals = { atom: 0, session: 0, day: 0, week: 0 };
  let iter = 0;
  // dirty backlog (global) is what we report at the end. For scoped runs we
  // additionally track in-scope-dirty so the loop terminates when our chain
  // is clean, even if unrelated dirty legos remain (they should!).
  let lastBacklog = countDirtyBacklog(db);
  let lastInScopeDirty = scopeCoords ? countDirtyInScope(db, scopeCoords) : lastBacklog;
  while (lastInScopeDirty > 0 && iter < maxIterations) {
    iter += 1;
    // Recount per-grain totals so progress UI's denominator stays accurate
    // across iterations (cascade reshapes the dirty set every pass). When
    // scoped, count only in-scope-dirty rows for accurate "N/M" display.
    const byGrain = scopeCoords
      ? (db
          .query(
            `SELECT grain, COUNT(*) as n FROM legos
              WHERE state='dirty' AND coord IN (${placeholdersFor(scopeCoords.size)})
              GROUP BY grain`,
          )
          .all(...Array.from(scopeCoords)) as Array<{ grain: string; n: number }>)
      : (db
          .query(
            "SELECT grain, COUNT(*) as n FROM legos WHERE state='dirty' GROUP BY grain",
          )
          .all() as Array<{ grain: string; n: number }>);
    progressCounters = { session: 0, day: 0, week: 0 };
    progressTotals = { session: 0, day: 0, week: 0 };
    for (const r of byGrain) {
      if (r.grain === "session") progressTotals.session = r.n;
      else if (r.grain === "day") progressTotals.day = r.n;
      else if (r.grain === "week") progressTotals.week = r.n;
    }
    log(
      `[cascade iter ${iter}${scopeCoords ? " scoped" : ""}] dirty: session=${progressTotals.session} day=${progressTotals.day} week=${progressTotals.week}`,
    );
    const r = await replayDirtyOnly(db, wrappedNarrate, budgets, log, scopeCoords);
    totals.atom += r.atoms_narrated;
    totals.session += r.sessions_narrated;
    totals.day += r.days_narrated;
    totals.week += r.weeks_narrated;
    const nowBacklog = r.dirty_backlog_remaining;
    const nowInScope = scopeCoords ? countDirtyInScope(db, scopeCoords) : nowBacklog;
    if (nowInScope === lastInScopeDirty) {
      log(
        `[cascade] no progress in iter ${iter} (in-scope dirty stuck at ${nowInScope}) — aborting`,
      );
      lastBacklog = nowBacklog;
      lastInScopeDirty = nowInScope;
      break;
    }
    lastBacklog = nowBacklog;
    lastInScopeDirty = nowInScope;
  }

  return {
    atoms_narrated: totals.atom,
    sessions_narrated: totals.session,
    days_narrated: totals.day,
    weeks_narrated: totals.week,
    duration_seconds: Math.round((Date.now() - startMs) / 1000),
    iterations: iter,
    // Scoped runs report GLOBAL backlog remaining (unrelated dirty stays);
    // CLI uses this to tell the user "N dirty legos still remaining" so they
    // can decide whether to run scripts/cascade-dirty.ts manually.
    dirty_backlog_remaining: lastBacklog,
  };
}

// Pure helper: SQL placeholder list "?,?,?". n must be >0 (caller checks).
function placeholdersFor(n: number): string {
  if (n === 0) return "NULL"; // safe: matches nothing
  return Array(n).fill("?").join(",");
}

// Count dirty legos whose coord is in the scope set. Used by runCascade's
// scoped-loop termination check. Empty scope returns 0 (loop exits cleanly).
function countDirtyInScope(db: Database, scope: Set<string>): number {
  if (scope.size === 0) return 0;
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM legos
        WHERE state='dirty' AND coord IN (${placeholdersFor(scope.size)})`,
    )
    .get(...Array.from(scope)) as { n: number } | undefined;
  return row?.n ?? 0;
}

// Look up a lego's start_ts by coord. Used to compute the parent coord when
// growing the scope set after a narration — the wrapper only sees req.coord,
// not req.start_ts. Returns undefined if the lego row doesn't exist (e.g.
// concurrent delete); caller treats that as "no parent to add".
function lookupLegoStartTs(
  db: Database,
  coord: string,
): { start_ts: number; grain: Grain } | undefined {
  const row = db
    .query<{ start_ts: number; grain: string }, [string]>(
      "SELECT start_ts, grain FROM legos WHERE coord = ? LIMIT 1",
    )
    .get(coord) as { start_ts: number; grain: string } | undefined;
  if (!row) return undefined;
  if (row.grain === "session" || row.grain === "day" || row.grain === "week") {
    return { start_ts: row.start_ts, grain: row.grain };
  }
  return undefined;
}

// Compute the parent coord for scope expansion. Mirrors the rule in
// propagateDirtyFromNarration. Post-Phase-8 the tick grain is gone, so
// every grain just delegates to parentCoordOf.
function parentCoordForScope(
  db: Database,
  grain: Grain,
  start_ts: number,
): string | null {
  void db;
  return parentCoordOf({ grain, start_ts });
}

// ---------------------------------------------------------------------------
// Main replay — raw-event simulation + rollup passes
// ---------------------------------------------------------------------------

export async function replay(db: Database, opts: ReplayOptions): Promise<ReplayResult> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const narrate = opts.narrate ?? defaultNarrate;
  const maxAtomNarrations = opts.maxAtomNarrations ?? 10_000;
  const maxSessionRollups = opts.maxSessionRollups ?? 2;
  const maxDayNarrations = opts.maxDayNarrations ?? 5;
  const maxWeekNarrations = opts.maxWeekNarrations ?? 3;

  if (opts.dirtyOnly) {
    return replayDirtyOnly(
      db,
      narrate,
      { maxAtomNarrations, maxSessionRollups, maxDayNarrations, maxWeekNarrations, since: opts.since },
      log,
    );
  }

  const identity = getUserIdentity(db) ?? undefined;
  const userContext = loadUserMarkdown(db) ?? undefined;
  const renderCtx: RenderContext = identity ? { user: identity } : {};

  try {
    // Filter events to [since, until] up front — the loop will only see in-range events.
    // since: strict cutoff for `--catchup N` window scoping. undefined = no lower bound.
    const inRange = opts.events.filter(
      (e) => e.ts <= opts.until && (opts.since === undefined || e.ts >= opts.since),
    );
    const allEvents = inRange.slice().sort((a, b) => a.ts - b.ts);

    if (allEvents.length === 0) {
      return {
        events_processed: 0,
        atoms_narrated: 0,
        sessions_narrated: 0,
        days_narrated: 0,
        weeks_narrated: 0,
        dirty_backlog_remaining: countDirtyBacklog(db),
      };
    }

  const startTs = allEvents[0]!.ts;
  const endTs = allEvents.at(-1)!.ts;

  if (opts.outputDir && !existsSync(opts.outputDir)) {
    mkdirSync(opts.outputDir, { recursive: true });
  }
  const outputDir = opts.outputDir;

  const existingNarration = (coord: string): { summary: string; content: string } | null => {
    const e = getLego(db, coord);
    if (e && e.content && e.summary) return { summary: e.summary, content: e.content };
    return null;
  };

  const persistLego = (lego: Lego) => upsertLego(db, lego);

  const delivered: Event[] = [];
  // Intra-walk efficiency cache. Atoms close once and cannot re-dirty during
  // a forward walk — skip re-processing within the same replay() call.
  const processedAtoms = new Set<string>();
  let atomNarrationCount = 0;
  let atomBacklog = 0;
  // Intra-walk efficiency cache. Sessions close once on inactivity and
  // cannot re-dirty during a forward walk — skip re-processing within the
  // same replay() call. NOT a reactive-model gate.
  const processedSessions = new Set<string>();
  const priorIndex = new PriorContextIndex();
  let cursor = 0;
  let eventsProcessed = 0;
  let now = startTs;
  let rollupNarrationCount = 0;
  let reusedSessionCount = 0;
  let dirtyBacklogSessions = 0;

  // Day/week counters + accumulators live in outer scope so the runDayPass /
  // runWeekPass closures can read and write them.
  //
  // dayEntriesByCoord: Map rather than array so if the day pass happens to
  // visit the same coord more than once within a single invocation (UNION of
  // dirtyDayRows + sessionDays), the week pass only sees the latest snapshot
  // and groupByWeek doesn't accumulate duplicates.
  const dayEntriesByCoord = new Map<string, PriorEntry>();
  let dayNarrationCount = 0;
  let reusedDayCount = 0;
  let dirtyBacklogDays = 0;
  let weekNarrationCount = 0;
  let reusedWeekCount = 0;

  // Pre-populate priorIndex + dayEntriesByCoord with already-done legos from
  // DB. Without this, day/week passes see only sessions/days processed during
  // THIS walk — so a day dirty-flag that fires at an early sim-tick narrates
  // with 0 sessions (its sessions are done in DB but haven't been rehydrated
  // into priorIndex yet). Result: stale day narrations that "0 sessions ·
  // passive events only" when the day actually has N done sessions.
  // Source-of-truth is the DB; hydrate from it up front.
  const doneLegoRows = db
    .query(
      `SELECT coord, grain, start_ts, end_ts, summary, content, subjects
         FROM legos
        WHERE state = 'done' AND grain IN ('atom', 'session', 'day', 'week')
        ORDER BY start_ts ASC`,
    )
    .all() as Array<{
      coord: string;
      grain: string;
      start_ts: number;
      end_ts: number;
      summary: string;
      content: string;
      subjects: string;
    }>;
  for (const row of doneLegoRows) {
    const entry: PriorEntry = {
      coord: row.coord,
      grain: row.grain as "atom" | "session" | "day" | "week",
      start_ts: row.start_ts,
      end_ts: row.end_ts,
      summary: row.summary ?? "",
      content: row.content ?? "",
      subjects: JSON.parse(row.subjects ?? "[]"),
    };
    priorIndex.add(entry);
    if (entry.grain === "day") dayEntriesByCoord.set(entry.coord, entry);
  }

  // Cap the simulation at the smaller of `until` and the event span.
  // + TICK_SEC slop: with tick-aligned session.end_ts (Phase 1 of
  // tick-aligned-sessions), the session end can be up to TICK_SEC later
  // than the last event's ts. The loop needs that extra slack so the
  // `now - session.end_ts > INACTIVITY_SEC` close-detection can fire.
  const loopEndTs = Math.min(opts.until, endTs + INACTIVITY_SEC + TICK_SEC + LOOP_TICK_SEC);

  type DayRow = { coord: string; start_ts: number; end_ts: number };

  // readyAsOf gates which days are eligible for narration: a day only narrates
  // when sim time has crossed (day.end_ts + INACTIVITY_SEC) — same grace the
  // session pass uses for inactivity-close. Called mid-walk after each session
  // pass with readyAsOf=now so the user sees each day's narration as soon as
  // its last session is done (instead of waiting for the end-of-replay sweep).
  // Called WITHOUT readyAsOf at end-of-replay to drain whatever remains
  // (typically the final day, which never had a "now > end_ts + grace" moment).
  const runDayPass = async (opts: { readyAsOf?: number } = {}): Promise<void> => {
    if (maxDayNarrations <= 0) return;
    const sessions = priorIndex.entriesByGrain("session");
    const sessionDays = groupByDay(sessions);

    const dirtyDayRows = db
      .query(
        `SELECT coord, start_ts, end_ts FROM legos WHERE grain='day' AND state='dirty'`,
      )
      .all() as DayRow[];
    const dirtyByCoord = new Map<string, DayRow>();
    for (const r of dirtyDayRows) dirtyByCoord.set(r.coord, r);

    const allCoords = new Set<string>();
    for (const c of sessionDays.keys()) allCoords.add(c);
    for (const c of dirtyByCoord.keys()) allCoords.add(c);
    if (allCoords.size === 0) return;

    const entries: Array<[string, PriorEntry[]]> = [];
    for (const c of allCoords) {
      entries.push([c, sessionDays.get(c) ?? []]);
    }
    const sorted = sortDirtyFirstByCoord(db, entries);

    for (const [dayCoordStr, childSessions] of sorted) {
      // No dedup for days — a day MAY re-narrate in the same replay() call
      // when a new session closes within it (each re-narration folds in the
      // new session content). Cheap path is the reuse-persist branch below
      // which fires when the day is already 'done' (no LLM call). Only
      // truly 'dirty' days incur a fresh LLM narration.
      const chronological = childSessions.slice().sort((a, b) => a.end_ts - b.end_ts);
      const dirtyRow = dirtyByCoord.get(dayCoordStr);

      // Day window is CALENDAR bounds (midnight → next midnight in Israel TZ)
      // from the coord itself — NOT derived from child sessions. Using session
      // bounds caused passive events that landed outside the session activity
      // window (e.g., emails at 08:00 when sessions ended at 04:31) to be
      // excluded from buildPassiveRollup. Calendar bounds fix Rule 2's blend.
      const dayRange = dayCoordToTsRange(dayCoordStr);
      const firstTs = dayRange?.start ?? (chronological[0]?.end_ts ?? dirtyRow?.start_ts ?? 0);
      const dayEnd = dayRange?.end ?? (chronological.at(-1)?.end_ts ?? dirtyRow?.end_ts ?? 0);
      // lastTs used for settled-check is still session-based (user wants
      // "narrate when last session closes + 15min"). dayEnd is calendar-based
      // and used for passive rollup window + persisted lego bounds.
      const lastTs = chronological.length > 0
        ? chronological[chronological.length - 1]!.end_ts
        : dayEnd;

      if (firstTs === 0 || dayEnd === 0) {
        // Defensive: malformed coord somehow — skip.
        continue;
      }

      // readyAsOf gate: when called mid-walk, only narrate days whose
      // calendar end + inactivity grace has passed in sim time. End-of-replay
      // calls pass no readyAsOf and skip this gate entirely.
      if (opts.readyAsOf !== undefined && dayEnd + INACTIVITY_SEC > opts.readyAsOf) {
        continue;
      }

      const sessionRollup: Event[] = chronological.map((e) => ({
        ts: e.end_ts,
        source: "engram",
        type: "session_narrated",
        payload: { coord: e.coord, content: e.content, summary: e.summary, grain: e.grain },
        subjects: [],
      }));

      // 2-kind enumeration: sessions + loose atoms (post-Phase-8; tick grain removed).
      // Mirrors buildTimelineForGrain("day") so forward-walk and dirty-only paths agree.
      // No-empty-legos: only include done children with non-empty content.
      const dayAtomRows = db
        .query(
          `SELECT coord, start_ts, end_ts, content, summary, subjects
             FROM legos WHERE grain='atom' AND start_ts >= ? AND start_ts < ?
               AND state='done' AND content IS NOT NULL AND content != ''
             ORDER BY start_ts ASC`,
        )
        .all(firstTs, dayEnd) as ChildLegoRow[];
      const daySessionRanges = chronological.map((e) => [e.start_ts, e.end_ts] as const);
      const dayIsCovered = (ts: number, ranges: readonly (readonly [number, number])[]) =>
        ranges.some(([s, e]) => ts >= s && ts < e);
      // Loose atoms = atoms NOT in any session range. Sessions inherit atom
      // coverage transitively through their compressed timelines.
      const looseDayAtoms = dayAtomRows.filter(
        (r) => !dayIsCovered(r.start_ts, daySessionRanges),
      );

      // NO passive rollup here. Atoms cover every event including passive
      // ones; sessions inherit via their atom-roll-up timelines. The legacy
      // buildPassiveRollup was duplicating content already covered by this chain.
      const rollupEvents: Event[] = [
        ...sessionRollup,
        ...legosToSyntheticEvents("atom", looseDayAtoms),
      ].sort((a, b) => a.ts - b.ts);
      const timeline = renderTimeline(rollupEvents, firstTs, renderCtx, { numberItems: true });

      const priorDay = existingNarration(dayCoordStr);
      const priorDayLego = getLego(db, dayCoordStr);
      const dayIsDirty = priorDayLego?.state === "dirty";

      // Reuse-before-budget: a clean day with existing narration always gets
      // re-persisted regardless of budget. Intentional alignment with
      // tick/session loops.
      if (priorDay && !dayIsDirty) {
        reusedDayCount++;
        const unionSubs = unionSubjects(
          chronological.flatMap((c) => c.subjects.map((s) => ({ subjects: [s] }))),
        );
        const dayEntry: PriorEntry = {
          coord: dayCoordStr,
          grain: "day",
          summary: priorDay.summary,
          content: priorDay.content,
          start_ts: firstTs,
          end_ts: dayEnd,
          subjects: unionSubs,
        };
        priorIndex.add(dayEntry);
        dayEntriesByCoord.set(dayCoordStr, dayEntry);
        persistLego({
          coord: dayCoordStr,
          grain: "day",
          start_ts: firstTs,
          end_ts: dayEnd,
          state: "done",
          stats: { session_count: chronological.length, loose_atom_count: looseDayAtoms.length },
          subjects: unionSubs,
          timeline,
          content: priorDay.content,
          summary: priorDay.summary,
        });
        // NOTE: do NOT markWeekDirtyFromDayTs here. Reuse-persist means the
        // day content did not change — no reason to re-narrate the week.
        // Without this guard, the day pass runs on every walk iteration and
        // would re-dirty the week forever, burning the week budget before
        // any real cascade arrives.
        continue;
      }

      if (dayNarrationCount >= maxDayNarrations) {
        if (dayIsDirty) dirtyBacklogDays += 1;
        log(`  (skipped ${dayCoordStr} — day budget reached)`);
        continue;
      }

      log(
        `\n[day] ${dayCoordStr}  · ${chronological.length} sessions` +
          (chronological.length === 0 ? ` · ${looseDayAtoms.length} loose atoms only` : ""),
      );
      try {
        const dayPriorText = buildPriorTextFromHistory(db, "day", firstTs);
        const r = await narrate({ grain: "day", coord: dayCoordStr, timeline, priorText: dayPriorText, identity, userContext });
        dayNarrationCount += 1;
        const secs = (r.elapsedMs / 1000).toFixed(1);
        log(`  narrated (${secs}s, ok=${r.ok}) :: ${r.summary.slice(0, 100)}`);

        const unionSubs = unionSubjects(
          chronological.flatMap((c) => c.subjects.map((s) => ({ subjects: [s] }))),
        );
        const dayEntry: PriorEntry = {
          coord: dayCoordStr,
          grain: "day",
          summary: r.summary,
          content: r.content,
          start_ts: firstTs,
          end_ts: dayEnd,
          subjects: unionSubs,
        };
        priorIndex.add(dayEntry);
        dayEntriesByCoord.set(dayCoordStr, dayEntry);
        persistLego({
          coord: dayCoordStr,
          grain: "day",
          start_ts: firstTs,
          end_ts: dayEnd,
          state: "done",
          stats: { session_count: chronological.length, loose_atom_count: looseDayAtoms.length },
          subjects: unionSubs,
          timeline,
          content: r.content,
          summary: r.summary,
        });
        propagateDirtyFromNarration(db, { grain: "day", start_ts: firstTs }, true);

        if (outputDir) {
          const childList = chronological
            .map((e) => `- [${e.coord}](${e.coord}.md) · ${fmtLocal(e.end_ts)} IST · ${e.grain} · ${e.summary}`)
            .join("\n");
          const md =
            `# day ${dayCoordStr}\n\n` +
            `- span: ${fmtLocal(firstTs)} → ${fmtLocal(lastTs)} IST\n` +
            `- child sessions: ${chronological.length}\n\n` +
            `## summary\n\n${r.summary}\n\n` +
            `## content\n\n${r.content}\n\n` +
            `## child sessions (chronological)\n\n${childList}\n\n` +
            `## rollup timeline (delta-based, child session summaries)\n\n\`\`\`\n${timeline}\n\`\`\`\n`;
          writeMarkdown(join(outputDir, `${dayCoordStr}.md`), md);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  narration FAILED: ${msg}`);
      }
    }
  };

  type WeekRow = { coord: string; start_ts: number; end_ts: number };

  // Same readyAsOf semantics as runDayPass. A week narrates when sim time has
  // crossed its end + INACTIVITY_SEC. For the standard 3-day sandbox fixture
  // (Mon-Wed of one week) sim time never reaches week-end so this only fires
  // at end-of-replay; for longer runs spanning multiple weeks, weeks narrate
  // incrementally as each one's Sunday-end + grace passes.
  const runWeekPass = async (opts: { readyAsOf?: number } = {}): Promise<void> => {
    if (maxWeekNarrations <= 0) return;
    const weekGroups = groupByWeek([...dayEntriesByCoord.values()]);

    const dirtyWeekRows = db
      .query(
        `SELECT coord, start_ts, end_ts FROM legos WHERE grain='week' AND state='dirty'`,
      )
      .all() as WeekRow[];
    const dirtyByCoord = new Map<string, WeekRow>();
    for (const r of dirtyWeekRows) dirtyByCoord.set(r.coord, r);

    const allCoords = new Set<string>();
    for (const c of weekGroups.keys()) allCoords.add(c);
    for (const c of dirtyByCoord.keys()) allCoords.add(c);
    if (allCoords.size === 0) return;

    const entries: Array<[string, PriorEntry[]]> = [];
    for (const c of allCoords) {
      entries.push([c, weekGroups.get(c) ?? []]);
    }
    const sorted = sortDirtyFirstByCoord(db, entries);

    for (const [weekCoordStr, childDays] of sorted) {
      const chronological = childDays.slice().sort((a, b) => a.end_ts - b.end_ts);
      const dirtyRow = dirtyByCoord.get(weekCoordStr);

      // Calendar bounds from coord — mirrors the day pass pattern.
      // Using children's span caused persisted end_ts to reflect only days
      // that existed at narration time, not the full Sun–Sat week.
      const weekRange = weekCoordToTsRange(weekCoordStr);
      const firstTs = weekRange?.start ?? (chronological[0]?.end_ts ?? dirtyRow?.start_ts ?? 0);
      const lastTs = weekRange?.end ?? (chronological.at(-1)?.end_ts ?? dirtyRow?.end_ts ?? 0);
      if (firstTs === 0 || lastTs === 0) continue;

      // readyAsOf gate (same semantics as runDayPass).
      if (opts.readyAsOf !== undefined && lastTs + INACTIVITY_SEC > opts.readyAsOf) {
        continue;
      }

      const rollupEvents: Event[] = chronological.map((e) => ({
        ts: e.end_ts,
        source: "engram",
        type: "day_narrated",
        payload: { coord: e.coord, content: e.content, summary: e.summary, grain: e.grain },
        subjects: [],
      }));
      const timeline = renderTimeline(rollupEvents, firstTs, renderCtx, { numberItems: true });

      const priorWeek = existingNarration(weekCoordStr);
      const priorWeekLego = getLego(db, weekCoordStr);
      const weekIsDirty = priorWeekLego?.state === "dirty";

      if (priorWeek && !weekIsDirty) {
        reusedWeekCount++;
        const weekSubs = unionSubjects(
          chronological.flatMap((c) => c.subjects.map((s) => ({ subjects: [s] }))),
        );
        persistLego({
          coord: weekCoordStr,
          grain: "week",
          start_ts: firstTs,
          end_ts: lastTs,
          state: "done",
          stats: { day_count: chronological.length },
          subjects: weekSubs,
          timeline,
          content: priorWeek.content,
          summary: priorWeek.summary,
        });
        continue;
      }

      if (weekNarrationCount >= maxWeekNarrations) {
        log(`  (skipped ${weekCoordStr} — week budget reached)`);
        continue;
      }

      log(`\n[week] ${weekCoordStr}  · ${chronological.length} days`);
      try {
        const weekPriorText = buildPriorTextFromHistory(db, "week", firstTs);
        const r = await narrate({ grain: "week", coord: weekCoordStr, timeline, priorText: weekPriorText, identity, userContext });
        weekNarrationCount += 1;
        const secs = (r.elapsedMs / 1000).toFixed(1);
        log(`  narrated (${secs}s, ok=${r.ok}) :: ${r.summary.slice(0, 100)}`);

        const weekSubs = unionSubjects(
          chronological.flatMap((c) => c.subjects.map((s) => ({ subjects: [s] }))),
        );
        persistLego({
          coord: weekCoordStr,
          grain: "week",
          start_ts: firstTs,
          end_ts: lastTs,
          state: "done",
          stats: { day_count: chronological.length },
          subjects: weekSubs,
          timeline,
          content: r.content,
          summary: r.summary,
        });

        if (outputDir) {
          const childList = chronological
            .map((e) => `- [${e.coord}](${e.coord}.md) · ${fmtLocal(e.end_ts)} IST · ${e.grain} · ${e.summary}`)
            .join("\n");
          const md =
            `# week ${weekCoordStr}\n\n` +
            `- span: ${fmtLocal(firstTs)} → ${fmtLocal(lastTs)} IST\n` +
            `- child days: ${chronological.length}\n\n` +
            `## summary\n\n${r.summary}\n\n` +
            `## content\n\n${r.content}\n\n` +
            `## child days (chronological)\n\n${childList}\n\n` +
            `## rollup timeline (delta-based, child day summaries)\n\n\`\`\`\n${timeline}\n\`\`\`\n`;
          writeMarkdown(join(outputDir, `${weekCoordStr}.md`), md);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  narration FAILED: ${msg}`);
      }
    }
  };

  while (now <= loopEndTs) {
    setSimulatedTime(now);

    // 1. Deliver events with ts <= now.
    while (cursor < allEvents.length && allEvents[cursor]!.ts <= now) {
      const e = allEvents[cursor]!;
      if (affectsNarration(e)) delivered.push(e);
      if (!opts.fromDb && opts.insertEvent) {
        opts.insertEvent(e);
      }
      eventsProcessed += 1;
      cursor += 1;
    }

    // 1.5. Atom pass — close + narrate atoms BEFORE the tick pass so the
    // tick pass can compress atom summaries via legosToSyntheticEvents("atom", rows).
    // Only events with a DB id (i.e. loaded from raw_events) can be atom-grouped;
    // synthetic test events (no id) would throw in detectAtoms.
    const deliveredWithId = delivered.filter((e) => e.id !== undefined);
    const atomsClosed = deliveredWithId.length > 0 ? closedAtoms(deliveredWithId, now) : [];
    for (const atom of atomsClosed) {
      if (processedAtoms.has(atom.coord)) continue;
      processedAtoms.add(atom.coord);

      // Resolve atom events from the in-memory delivered array. Event.id is
      // optional in the type (absent for synthetic events) but all events in
      // `delivered` come from DB rows and will have numeric ids.
      // Resolved here (before both reuse and narrate paths) so subjects can
      // be populated for priorIndex.add in the reuse path too.
      const idSet = new Set<number>(atom.event_ids);
      const atomEvents = delivered.filter((e) => e.id !== undefined && idSet.has(e.id as number));

      // Reuse already-done lego (incremental re-run / resume).
      const priorLego = getLego(db, atom.coord);
      if (priorLego && priorLego.state === "done") {
        priorIndex.add({
          coord: atom.coord,
          grain: "atom",
          summary: priorLego.summary,
          content: priorLego.content,
          start_ts: priorLego.start_ts,
          end_ts: priorLego.end_ts,
          subjects: unionSubjects(atomEvents),
        });
        continue;
      }

      if (atomNarrationCount >= maxAtomNarrations) {
        atomBacklog += 1;
        log(`  (skipped — atom narration budget reached; backlog +1, total: ${atomBacklog})`);
        continue;
      }

      log(
        `\n[atom-close ${fmtLocal(now)} IST] atom ${atom.coord}  ${atom.source} · ${atomEvents.length} events`,
      );
      try {
        const r = await narrateAtomGrain(db, atom, atomEvents, {
          user: identity,
            callOllamaOverride: opts.narrateAtomOverride,
        });
        if (r.ok) {
          atomNarrationCount += 1;
          priorIndex.add({
            coord: atom.coord,
            grain: "atom",
            summary: r.summary!,
            content: r.content!,
            start_ts: atom.start_ts,
            end_ts: atom.end_ts,
            subjects: unionSubjects(atomEvents),
          });
        } else {
          log(`  atom narration FAILED (${r.failureKind}); will retry via dirty-only`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  atom narration THREW: ${msg}`);
      }
    }

    // 2. Session pass — dirty-first ordering, budget ceiling.
    //    Tick pass removed in Phase 8 of V7 migration; sessions consume atoms
    //    directly via the buildTimelineForGrain("session") branch.
    const sessionsClosed = closedSessions(delivered, now);
    const sessionsSorted = sortDirtyFirstSessions(db, sessionsClosed, processedSessions);
    for (const s of sessionsSorted) {
      if (processedSessions.has(s.id)) continue;

      // Pull atom lego rows from DB. Post-Phase-8 sessions consume atoms
      // directly (the tick layer is gone). Query all rows regardless of state:
      // the singleton rule and the dirty/ready gate both need structural
      // presence — we have to SEE pending children to gate on them. The
      // no-empty-legos filter is applied separately just before
      // `legosToSyntheticEvents` consumes rows for timeline construction.
      const sessionAtomStateRows = db
        .query(
          `SELECT coord, state, start_ts, end_ts, content, summary, subjects
             FROM legos WHERE grain='atom' AND start_ts >= ? AND start_ts < ?
             ORDER BY start_ts ASC`,
        )
        .all(s.start_ts, s.end_ts) as Array<ChildLegoRow & { state: string }>;
      const sessionAtomRows: ChildLegoRow[] = sessionAtomStateRows;
      const looseAtoms = sessionAtomRows;
      const itemCount = looseAtoms.length;

      // Singleton rule: sessions with < 2 children do NOT form — the child
      // stays loose for the day grain to pick up directly.
      if (itemCount < 2) {
        log(`  [session] ${s.id} — singleton (${itemCount} child) — staying loose for day grain`);
        continue;
      }

      // Gate: block if any atom in the session window is still dirty/ready
      // (hasn't finished narration). We can't roll up a session whose atoms
      // are not yet narrated — the LLM has nothing to read.
      const BLOCKING_STATES = new Set(["dirty", "ready"]);
      const notDoneChildren = sessionAtomStateRows.filter((r) => BLOCKING_STATES.has(r.state));
      if (notDoneChildren.length > 0) continue;

      processedSessions.add(s.id);
      const sessionSubjects: Subject[] = unionSubjects(s.events);
      const lookupSubjects = filterSubjectsForLookup(sessionSubjects);
      const priorCtx = priorIndex.lookup(lookupSubjects, s.start_ts, {
        maxTotal: 6,
        maxWithContent: 2,
        maxTotalChars: 2500,
        contentPreviewChars: 260,
      });
      const priorContextRefTs = s.start_ts;
      const rollupTimelineRefTs = looseAtoms.length > 0
        ? looseAtoms[0]!.start_ts
        : s.start_ts;
      const priorText = renderPriorContext(priorCtx, priorContextRefTs);

      // Build atoms-only session timeline (post-Phase-8; tick grain removed).
      // No-empty-legos: filter to done-with-content rows here. The raw
      // sessionAtomRows are kept above for gate + singleton structural
      // decisions, but the timeline ONLY shows children that have real
      // narration content.
      const hasNarration = (r: ChildLegoRow & { state?: string }) =>
        (r.state === undefined || r.state === "done") &&
        r.content !== null && r.content !== "";
      const buildSessionTimeline = (): string => {
        const events = legosToSyntheticEvents("atom", looseAtoms.filter(hasNarration as any));
        return renderTimeline(events, rollupTimelineRefTs, renderCtx, { numberItems: true });
      };

      // Incremental: reuse prior clean narration.
      const priorSession = existingNarration(s.id);
      const priorSessionLego = getLego(db, s.id);
      const sessionIsDirty = priorSessionLego?.state === "dirty";
      if (priorSession && !sessionIsDirty) {
        reusedSessionCount++;
        const timeline = buildSessionTimeline();
        priorIndex.add({
          coord: s.id,
          grain: "session",
          summary: priorSession.summary,
          content: priorSession.content,
          start_ts: s.start_ts,
          end_ts: s.end_ts,
          subjects: sessionSubjects,
        });
        persistLego({
          coord: s.id,
          grain: "session",
          start_ts: s.start_ts,
          end_ts: s.end_ts,
          state: "done",
          stats: { event_count: s.events.length, atom_count: looseAtoms.length },
          subjects: sessionSubjects,
          timeline,
          content: priorSession.content,
          summary: priorSession.summary,
        });
        // NOTE: do NOT markDayDirtyFromSessionTs here. Reuse-persist means the
        // session content did not change — no reason to re-narrate the day.
        // Without this guard, the session reuse-persist would re-dirty its day
        // on every walk iteration, triggering a day→week cascade of wasteful
        // LLM narrations (measured: 142 narrations per 5-min poll with only 6
        // new adapter events). Matches the day reuse-persist fix at line 527.
        continue;
      }

      if (rollupNarrationCount >= maxSessionRollups) {
        if (sessionIsDirty) dirtyBacklogSessions += 1;
        log(`  (skipped — rollup narration budget reached)`);
        continue;
      }

      const timeline = buildSessionTimeline();
      try {
        const r = await narrate({ grain: "session", coord: s.id, timeline, priorText, identity, userContext });
        rollupNarrationCount += 1;
        const secs = (r.elapsedMs / 1000).toFixed(1);
        log(
          `\n[session-close ${fmtLocal(now)} IST] session ${s.id}  ${fmtLocal(s.start_ts)} → ${fmtLocal(s.end_ts)} IST · ${looseAtoms.length} atoms · ${priorCtx.length} priors` +
            `\n  narrated (${secs}s, ok=${r.ok}) :: ${r.summary.slice(0, 100)}`,
        );

        priorIndex.add({
          coord: s.id,
          grain: "session",
          summary: r.summary,
          content: r.content,
          start_ts: s.start_ts,
          end_ts: s.end_ts,
          subjects: sessionSubjects,
        });
        persistLego({
          coord: s.id,
          grain: "session",
          start_ts: s.start_ts,
          end_ts: s.end_ts,
          state: "done",
          stats: { event_count: s.events.length, atom_count: looseAtoms.length },
          subjects: sessionSubjects,
          timeline,
          content: r.content,
          summary: r.summary,
        });
        propagateDirtyFromNarration(db, { grain: "session", start_ts: s.start_ts }, true);

        if (outputDir) {
          const sessionPointers = sourcePointers(s.events);
          const childAtomList = looseAtoms
            .map((a) => `- [${a.coord}](${a.coord}.md) · ${fmtLocal(a.start_ts)} IST`)
            .join("\n");
          const md =
            `# session ${s.id}\n\n` +
            `- span: ${fmtLocal(s.start_ts)} → ${fmtLocal(s.end_ts)} IST\n` +
            `- child atoms: ${looseAtoms.length}\n` +
            `- messages: ${s.events.length}\n` +
            `- narrated at simulated loop-tick ${fmtLocal(now)} IST (${secs}s)\n` +
            `- raw source: ${sessionPointers.files.join(", ") || "—"}\n\n` +
            `## summary\n\n${r.summary}\n\n` +
            `## content\n\n${r.content}\n\n` +
            `## child atoms (drill-down)\n\n${childAtomList}\n\n` +
            (priorText
              ? `## prior context fed to LLM\n\n\`\`\`\n${priorText}\n\`\`\`\n\n`
              : `## prior context fed to LLM\n\n(none)\n\n`) +
            `## rollup timeline (delta-based, child summaries)\n\n\`\`\`\n${timeline}\n\`\`\`\n`;
          writeMarkdown(join(outputDir, `${s.id}.md`), md);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  narration FAILED: ${msg}`);
      }
    }

    // INCREMENTAL DAY + WEEK NARRATION: as soon as a day's calendar end +
    // INACTIVITY_SEC grace has passed in sim time, narrate it (and the week
    // containing it, if eligible). User wants to see each day's narration the
    // moment its last session settles — not at the end-of-replay sweep, which
    // is the old single-batch behavior. Days/weeks already 'done' fall into
    // runDayPass's reuse path (cheap re-persist, no LLM call), so calling
    // each loop tick is safe — the LLM call fires once per day, the first
    // time it crosses the readiness threshold.
    await runDayPass({ readyAsOf: now });
    await runWeekPass({ readyAsOf: now });

    now += LOOP_TICK_SEC;
  }

  // runDayPass / runWeekPass — called ONCE per replay() invocation, AFTER
  // the outer tick/session while loop. End-of-day / end-of-week semantics:
  // each day narrates at most once per replay() call, reflecting everything
  // its child sessions produced. Live-mode catchup is the union of multiple
  // replay() calls — each call's terminal pass handles whatever boundary
  // crossings happened in that window.
  await runDayPass();
  await runWeekPass();

  log(
    `\ndone (session grain) · ${processedSessions.size} sessions rolled up · ${rollupNarrationCount} session narrations` +
      (reusedSessionCount > 0 ? ` · ${reusedSessionCount} sessions reused` : ""),
  );

  log(
    `\ndone (day grain) · ${dayNarrationCount} day narrations · ${weekNarrationCount} week narrations` +
      (reusedDayCount > 0 ? ` · ${reusedDayCount} days reused` : "") +
      (reusedWeekCount > 0 ? ` · ${reusedWeekCount} weeks reused` : ""),
  );

    return {
      events_processed: eventsProcessed,
      atoms_narrated: atomNarrationCount,
      sessions_narrated: rollupNarrationCount,
      days_narrated: dayNarrationCount,
      weeks_narrated: weekNarrationCount,
      dirty_backlog_remaining: countDirtyBacklog(db),
    };
  } finally {
    // CRITICAL: clear the simulated clock so the next caller (poll-loop tick,
    // live-mode ingestor, etc) sees real wall time regardless of how we exit —
    // a thrown error mid-walk would otherwise leave the clock frozen and wedge
    // the poller forever on the same empty window.
    clearSimulatedTime();
  }
}

// ---------------------------------------------------------------------------
// Dirty-first sorting helpers
//
// Sessions come from the grouper in chronological order. Sorting
// dirty-first means: for each candidate, ask the DB "is this coord a dirty
// lego?" and use that as the primary sort key. The grouper's ts-asc order
// is preserved as the secondary key.
// ---------------------------------------------------------------------------

function sortDirtyFirstSessions<T extends { id: string; start_ts: number }>(
  db: Database,
  items: T[],
  already: Set<string>,
): T[] {
  const pending = items.filter((s) => !already.has(s.id));
  const states = getLegoStates(db, pending.map((s) => s.id));
  return pending.slice().sort((a, b) => {
    const da = states.get(a.id) === "dirty" ? 0 : 1;
    const db_ = states.get(b.id) === "dirty" ? 0 : 1;
    if (da !== db_) return da - db_;
    return a.start_ts - b.start_ts;
  });
}

function sortDirtyFirstByCoord<V>(db: Database, entries: Array<[string, V]>): Array<[string, V]> {
  const states = getLegoStates(db, entries.map(([c]) => c));
  return entries.slice().sort(([a], [b]) => {
    const da = states.get(a) === "dirty" ? 0 : 1;
    const db_ = states.get(b) === "dirty" ? 0 : 1;
    if (da !== db_) return da - db_;
    return a.localeCompare(b);
  });
}

function countDirtyBacklog(db: Database): number {
  const row = db.query(`SELECT COUNT(*) AS n FROM legos WHERE state = 'dirty'`).get() as
    | { n: number }
    | undefined;
  return row?.n ?? 0;
}

/**
 * Rule 2: synthetic rollup events for passive raw events in a day's window.
 * Passive sources (gmail, calendar) don't form sessions, so they don't appear
 * in the child-session rollup. We inject them as one-line entries so the day
 * narrator sees "sessions you did + things that happened to you" in order.
 *
 * Phase 8 split: gmail rows EXPLICITLY tagged passive (active===false — i.e.,
 * the user wasn't sender or in `to`) collapse into a single "(plus N
 * mailing-list / non-direct emails arrived)" line so newsletters don't drown
 * the timeline. Direct-addressed gmail (active===true) is filtered out by the
 * isActiveEvent predicate above and doesn't reach this rollup at all — it
 * participates in session clustering instead. Untagged legacy gmail rows
 * (active===NULL) fall through to the per-row rendering via the predicate's
 * source-level fallback; the strict `active === false` check below distinguishes
 * tagged-passive from untagged.
 */
// Exported for tests — production callers stay inside service.ts.
//
// Each passive event dispatches to its connector's renderer via `connectorMap`.
// `formatPassiveOneLiner` is only a fallback for sources without a renderer.
export function buildPassiveRollup(
  db: Database,
  firstTs: number,
  lastTs: number,
  user?: UserIdentity,
): Event[] {
  // filter_rules are applied by default inside getRawEvents — no explicit
  // filterSql needed. Hide is hide; the rule fires regardless of which
  // call site requested the events.
  const rows = getRawEvents(db, {
    since: firstTs,
    until: lastTs,
    asc: true,
    limit: 500,
  });
  const passives = rows.filter((r) => !isActiveEvent(r));

  const events: Event[] = [];
  let nonDirectGmailCount = 0;

  const ctx: RenderContext = { user };

  for (const r of passives) {
    if (r.source === "gmail" && r.active === false) {
      nonDirectGmailCount += 1;
      continue;
    }
    // Dispatch to the per-source connector renderer for prose. Falls back
    // to formatPassiveOneLiner only when the source has no registered
    // renderer (defensive — every shipping connector has a render.ts).
    const renderer = connectorMap[r.source]?.render;
    const synthEvent = {
      ts: r.ts,
      source: r.source,
      type: r.type,
      payload: r.payload,
      subjects: [],
      id: r.id,
      active: r.active,
    } as Event;
    const proseLine = renderer
      ? renderer(synthEvent, ctx)
      : formatPassiveOneLiner({ source: r.source, type: r.type, payload: r.payload });
    if (!proseLine) continue;
    events.push({
      ts: r.ts,
      source: "engram",
      type: "passive_summary",
      id: r.id,
      payload: {
        original_source: r.source,
        original_type: r.type,
        one_line: proseLine,
      },
      subjects: [],
    });
  }
  if (nonDirectGmailCount > 0) {
    events.push({
      ts: lastTs,
      source: "engram",
      type: "passive_summary",
      payload: {
        one_line: `(plus ${nonDirectGmailCount} mailing-list / non-direct emails arrived)`,
      },
      subjects: [],
    });
  }
  return events;
}

function formatPassiveOneLiner(evt: {
  source: string;
  type: string;
  payload: Record<string, unknown>;
}): string {
  const p = evt.payload ?? {};
  if (evt.source === "gmail") {
    const sender = (p.sender as string) || (p.sender_text as string) || "?";
    const subject = (p.subject as string) || "(no subject)";
    const dir = evt.type === "email_sent" ? "→" : "←";
    const prep = dir === "←" ? "from" : "to";
    return `${dir} email ${prep} ${sender}: ${subject}`;
  }
  if (evt.source === "calendar") {
    const title = (p.title as string) || (p.summary as string) || "(untitled)";
    return `[cal] ${title}`;
  }
  return `[${evt.source}] ${evt.type}`;
}
