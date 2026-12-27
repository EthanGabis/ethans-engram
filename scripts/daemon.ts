#!/usr/bin/env bun
// Engram daemon. Orchestrates adapter fanout → event insert → replay on a loop.
//
// Flow per LIVE tick:
//   1. Promise.all fanout across enabled sources:
//        since = getLastPollTs(db, source) ?? 0
//        until = nowSeconds()
//        spawn the connector's adapter with --since-ts <since> --until-ts <until>
//        parse stdout as NDJSON → insertEvent
//        on exit 0: setLastPollTs(db, source, until); on failure: skip advance.
//   2. await replay(db, { until: nowSeconds() })
//   3. emit progress (TTY one-liner, JSON envelope when piped)
//   4. sleep poll_interval_sec
//
// Catchup mode (--catchup N): one adapter call per source for the full N-day window (capped by
//   each source's watermark), insert all events, then narrate once over the full set.
//
// Test strategy: runDaemon(opts) accepts injected `spawnFn` + `replayFn` so the
// Bun.spawn + ollama path can be stubbed out. Also accepts `maxTicks` so tests
// can run a bounded number of loop iterations deterministically.
//
// Usage:
//   bun scripts/daemon.ts                    live poll loop, default interval 300s
//   bun scripts/daemon.ts --catchup 30       batch-pre-fetch 30 days of history, then go live
//   bun scripts/daemon.ts --catchup 7        1 week catchup
//   bun scripts/daemon.ts --interval 60      live poll every 60s (overrides config)

import { existsSync, writeFileSync, unlinkSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn as bunSpawn, type Subprocess } from "bun";
import type { Database } from "bun:sqlite";

import { openDb, defaultDbPath, insertEvent, getLastPollTs, setLastPollTs, getRawEvents } from "../src/db";
import { loadConfig, getDaemonConfig, addFilterRules, getFilterRules, ruleKey, type EngramConfig, type FilterRule } from "../src/config";
import { loadDotEnv } from "../src/dotenv";
import { nowSeconds, fmtLocal, tsAtLocalMidnight, dateStrOf } from "../src/clock";
import {
  replay,
  replayDirtyOnly,
  type NarrateFn,
  type NarrateRequest,
  type NarrateResponse,
  type ReplayResult,
} from "../src/replay/service";
import { closeStaleWindows } from "../src/db/close-helpers";
import { orchestrate } from "../src/orchestrator/index";
import { rehydrate } from "../src/orchestrator/rehydrate";
import { createNarratorWrapper, type GrainEvent } from "../src/orchestrator/narrator-wrapper";
import { makeNarratingSignal, clearNarrating } from "../src/orchestrator/narrating-signal";
import { triggerOrchestrate, clearTriggers, setCatchupInProgress } from "../src/orchestrator/trigger";
import { drainVectors } from "../src/heatfind/drain-vectors";
import { vectorsTableExists } from "../src/db/lego-vectors";
import { supersedeEvents } from "../src/orchestrator/supersede";
import {
  scoreGmailReview,
  finalHideRows,
  resolveUserEmails,
  type CatchupReview,
  type CatchupReviewRow,
  type CatchupApproval,
} from "../src/orchestrator/catchup-scan";
import { invalidateFilterRuleCache } from "../src/events/predicates";
// Aliased: src/replay/service also exports a `NarrateFn` with a different request shape
// (grain+coord+timeline instead of lego+db). The two are not interchangeable.
import type { NarrateFn as OrchestratorNarrateFn } from "../src/orchestrator/drain";

// Memoized orchestrator narrator — created lazily on first event so daemon
// startup stays fast when ENGRAM_ORCHESTRATOR is off. Reused across all
// insertEvent calls in this process so the 30s debounce + 5min max-wait
// share state across sources.
let orchestratorNarrateInstance: OrchestratorNarrateFn | null = null;
function getOrchestratorNarrate(): OrchestratorNarrateFn {
  if (orchestratorNarrateInstance) return orchestratorNarrateInstance;
  const fn = createNarratorWrapper({
    stubNonAtom: process.env.ENGRAM_ORCHESTRATOR_STUB_NONATOM === "1",
    stubAll: process.env.ENGRAM_ORCHESTRATOR_STUB_ALL === "1",
  });
  orchestratorNarrateInstance = fn;
  return fn;
}
import { buildNarrateSystemPrompt, buildNarrateUserPrompt } from "../src/narrate/prompt";
import { callOllama } from "../src/narrate/ollama";
import type { Event } from "../src/types";
import type { SourceName } from "../src/connectors/types";
import { connectors, connectorMap } from "../src/connectors/index";
import { makePrivate } from "../src/private-files";

export type { SourceName };

// ---------------------------------------------------------------------------
// Orchestrator gate
// ---------------------------------------------------------------------------

/**
 * True unless ENGRAM_ORCHESTRATOR=0. The same test as `insertEvent` in src/db/index.ts, so
 * ingest, live ticks and catchup always take the same path.
 */
export function orchestratorEnabled(): boolean {
  return process.env.ENGRAM_ORCHESTRATOR !== "0";
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AdapterRun {
  source: SourceName;
  events: number;
  ok: boolean;
  error?: string;
}

export interface TickResult {
  ts: number;
  mode: "live" | "catchup";
  catchup_day?: number;
  catchup_days?: number;
  adapters: Record<string, number>;
  legos_narrated: {
    session: number;
    day: number;
    week: number;
  };
  dirty_backlog_remaining: number;
}

/**
 * Injection point for the subprocess spawn. The real impl wraps Bun.spawn
 * and yields stdout NDJSON lines + the exit code. Tests stub this to feed
 * canned events without forking.
 */
export interface SpawnedAdapter {
  lines: AsyncIterable<string>;
  exited: Promise<number>;
}

export type SpawnFn = (source: SourceName, sinceTs: number, untilTs: number) => SpawnedAdapter;

export type ReplayFn = (db: Database, untilTs: number, sinceTs?: number) => Promise<ReplayResult>;

export interface RunDaemonOptions {
  db: Database;
  config: EngramConfig;
  catchupDays?: number; // if > 0, run catchup before live
  /**
   * Full rebuild; only used with catchupDays>0. runCatchup then (a) ignores each source's
   * watermark so the whole N-day window is fetched again, and (b) copies the DB and deletes the
   * window's legos before it narrates. raw_events are never touched. The default is false, so a
   * daemon restart never wipes and narrates again.
   */
  full?: boolean;
  /**
   * Approval of the hide-list in a `--full` catchup. After the scan, runCatchup calls this with
   * the review, waits for the decision (accept / unhide / add), applies it and then narrates, all
   * in one process. By default it reads one JSON line from stdin; EOF or no input accepts the
   * proposal. Called only when full=true and the scan finds senders to review.
   */
  readApproval?: (review: CatchupReview) => Promise<CatchupApproval>;
  pollIntervalSec?: number; // overrides config (live mode only)
  maxTicks?: number; // test hook — stop after N live ticks
  /** Override for wall-clock "now" — used in tests to bound catchup. */
  realNowSec?: () => number;
  spawnFn?: SpawnFn;
  /** Live-tick replay (dirty-only reactive path). Defaults to defaultReplay. */
  replayFn?: ReplayFn;
  /**
   * Catchup replay (full raw-event walk). Defaults to catchupReplay. Separate
   * from replayFn because catchup needs the detector/grouper simulation to
   * create lego rows from a blank DB, whereas live-tick uses reactive
   * dirty-only narration.
   */
  catchupReplayFn?: ReplayFn;
  /** Embed newly-narrated legos into lego_vectors after each replay (live tick +
   *  post-catchup). Defaults to drainVectors (hits Ollama). Tests inject a
   *  mockEmbed-backed stub to stay hermetic. */
  vectorDrainFn?: (db: Database) => Promise<{ embedded: number; updated: number }>;
  log?: (msg: string) => void;
  logErr?: (msg: string) => void;
  /** Inherits the daemon's `process.stdout.isTTY` check. Tests force false. */
  isTty?: boolean;
  /** Sleep function (so tests can no-op it). */
  sleep?: (ms: number) => Promise<void>;
  /** Override lockfile path (tests inject a temp path). */
  lockPath?: string;
}

// ---------------------------------------------------------------------------
// Adapter discovery + enablement
// ---------------------------------------------------------------------------

const REPO_ROOT = join(import.meta.dir, "..");

/**
 * Source is enabled iff config marks it `connected: true` AND the connector
 * has an adapterPath whose file exists on disk. Strict semantic: the daemon
 * only polls sources the user explicitly connected via `engram connect
 * <source>` (or that the one-time grandfather migration in src/config.ts
 * stamped on first load for already-set-up installs). Hand-edited path-only
 * configs do NOT get polled.
 */
export function enabledSources(config: EngramConfig): SourceName[] {
  const out: SourceName[] = [];
  for (const c of connectors) {
    const sourceConfig = config.sources[c.id as keyof typeof config.sources] as
      | { connected?: boolean }
      | undefined;
    if (sourceConfig?.connected !== true) continue;
    if (!c.adapterPath) continue;
    const absPath = process.env.ENGRAM_DIST
      ? join(process.env.ENGRAM_DIST, `adapter-${c.id}.js`)
      : join(REPO_ROOT, c.adapterPath);
    if (existsSync(absPath)) out.push(c.id as SourceName);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Default spawn implementation (production path)
// ---------------------------------------------------------------------------

function defaultSpawn(source: SourceName, sinceTs: number, untilTs: number): SpawnedAdapter {
  const relPath = connectorMap[source]?.adapterPath;
  if (!relPath) throw new Error(`no adapterPath registered for source: ${source}`);
  const adapterPath = process.env.ENGRAM_DIST
    ? join(process.env.ENGRAM_DIST, `adapter-${source}.js`)
    : join(REPO_ROOT, relPath);
  const proc = bunSpawn(
    ["bun", adapterPath, "--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
    // Without `env`, Bun gives the child the environment from before ~/.engram/.env was loaded.
    { env: process.env, stdout: "pipe", stderr: "inherit" },
  ) as Subprocess<"ignore", "pipe", "inherit">;

  async function* iterLines(): AsyncGenerator<string> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) yield line;
      }
    }
    if (buf.trim()) yield buf;
  }

  return { lines: iterLines(), exited: proc.exited };
}

// ---------------------------------------------------------------------------
// Default replay wrapper (production path)
// ---------------------------------------------------------------------------

// Production narrator — calls Ollama. replayDirtyOnly takes NarrateFn as a
// required arg; we inline the wrapper here so the daemon owns its own default.
const defaultNarrate: NarrateFn = async (req: NarrateRequest): Promise<NarrateResponse> => {
  const system = buildNarrateSystemPrompt();
  const user = buildNarrateUserPrompt({
    grain: req.grain,
    coord: req.coord,
    timeline: req.timeline,
    priorContext: req.priorText || undefined,
    userContext: req.userContext,
  });
  const t0 = Date.now();
  const r = await callOllama(system, user);
  return { ...r, elapsedMs: Date.now() - t0 };
};

// Progress sink for catchup. Appends each GrainEvent as one JSON line to the file in
// ENGRAM_PROGRESS_NDJSON; undefined when the variable is not set. Write errors are ignored:
// progress output must not stop a catchup.
function makeProgressNdjsonSink(): ((ev: GrainEvent) => void) | undefined {
  const path = process.env.ENGRAM_PROGRESS_NDJSON;
  if (!path) return undefined;
  return (ev: GrainEvent) => {
    try { appendFileSync(path, JSON.stringify(ev) + "\n"); } catch {}
  };
}

// Replay through the orchestrator, for the poll loop and for catchup. orchestrate() closes the ready
// windows and narrates the dirty legos; only the amount of work differs. Adapts DrainResult to
// ReplayResult. Catchup passes { dayPartitioned: true, onProgress } to go through the days in order.
// Exported so that tests can call it without the env flag in defaultReplay.
export async function orchestratorReplay(
  db: Database,
  asOf: number,
  opts: { dayPartitioned?: boolean; onProgress?: (ev: GrainEvent) => void } = {},
): Promise<ReplayResult> {
  // Live-watch "narrating" signal: published around each physical narration so
  // the web UI can animate the node the model is on right now. Covers BOTH
  // catchup and live (defaultReplay delegates to orchestratorReplay).
  const narrate = createNarratorWrapper({
    stubNonAtom: process.env.ENGRAM_ORCHESTRATOR_STUB_NONATOM === "1",
    // ENGRAM_ORCHESTRATOR_STUB_ALL is for hermetic tests only — production
    // and sandbox runs must always hit the real narrator.
    stubAll: process.env.ENGRAM_ORCHESTRATOR_STUB_ALL === "1",
    // The wrapper emits item_done/cluster_done from the day walk; the drain
    // loop emits day_start/day_done. Thread the SAME sink into both.
    onProgress: opts.onProgress,
    // Catchup narrates leaf atoms inside the day walk; LIVE leaves them to the
    // atom-grain drain phase (keeps LIVE behaviorally unchanged — a pending
    // near-midnight atom is not closed early by the day walk). Tied to the SAME
    // condition that sets dayPartitioned, NOT to onProgress (catchup must
    // narrate leaves even when ENGRAM_PROGRESS_NDJSON is unset → onProgress
    // undefined).
    narrateLeaves: opts.dayPartitioned === true,
    signal: makeNarratingSignal(db),
  });
  const result = await orchestrate(db, narrate, asOf, {
    log: (msg: string) => process.stderr.write(`[orchestrate] ${msg}\n`),
    dayPartitioned: opts.dayPartitioned,
    onProgress: opts.onProgress,
  });
  return {
    // events_processed is a forward-walk concept; in the orchestrator model
    // events flow through onEventInserted at insertEvent time, not at drain
    // time, so this count is intentionally 0 here.
    events_processed: 0,
    atoms_narrated: result.narrated.atom,
    sessions_narrated: result.narrated.session,
    days_narrated: result.narrated.day,
    weeks_narrated: result.narrated.week,
    dirty_backlog_remaining: result.remaining,
  };
}

// Live-mode replay. Each tick closes windows whose time has passed and narrates only the legos
// marked dirty, so it never reads finished history again.
//
// Catchup without the orchestrator uses the full replay() walk, because a fresh backfill has no
// lego rows yet for the dirty-only path to pick up.
//
// With the orchestrator on, both paths go to orchestratorReplay.
async function defaultReplay(db: Database, _untilTs: number): Promise<ReplayResult> {
  const now = nowSeconds();
  if (orchestratorEnabled()) {
    return orchestratorReplay(db, now);
  }
  closeStaleWindows(db, now);
  // Unlimited narration budgets for daemon-driven replay. The service's
  // defaults exist to keep one-shot harness runs bounded; the poller
  // needs to drain whatever's dirty each cycle.
  return replayDirtyOnly(
    db,
    defaultNarrate,
    {
      maxAtomNarrations: 10_000,
      maxSessionRollups: 1_000,
      maxDayNarrations: 500,
      maxWeekNarrations: 100,
    },
    (msg: string) => process.stderr.write(`[replay] ${msg}\n`),
  );
}

// Catchup replay: runs once at daemon start, for --catchup N or an automatic catchup. The legacy
// pipeline walks all raw events here, because it has to create the lego rows first.
async function catchupReplay(db: Database, untilTs: number, sinceTs?: number): Promise<ReplayResult> {
  if (orchestratorEnabled()) {
    // Catchup in orchestrator mode assumes raw_events are already in DB and
    // onEventInserted has created pending placeholders (either via the live
    // insertEvent path or via scripts/bootstrap-new-db.ts's rehydrate step).
    // orchestrate() handles the rest — same call shape as live mode.
    //
    // dayPartitioned:true → chronological per-day, cluster-by-cluster drain.
    // ENGRAM_PROGRESS_NDJSON (optional, off by default) → append each progress
    // event as one JSON line to that file so the web UI / a tail can watch the
    // tree build in order. When unset, onProgress is undefined and NOTHING is
    // emitted.
    return orchestratorReplay(db, untilTs, {
      dayPartitioned: true,
      onProgress: makeProgressNdjsonSink(),
    });
  }
  const events = getRawEvents(db, { since: sinceTs, until: untilTs, asc: true, limit: 1_000_000, includeInfrastructure: true });
  return replay(db, {
    until: untilTs,
    since: sinceTs,
    events,
    fromDb: true,
    maxAtomNarrations: 10_000,
    maxSessionRollups: 1_000,
    maxDayNarrations: 500,
    maxWeekNarrations: 100,
    log: (msg: string) => process.stderr.write(`[replay] ${msg}\n`),
  });
}

// ---------------------------------------------------------------------------
// Shared adapter runner — used by both catchup (batch-pre-fetch) and live.
// Pulls NDJSON events from the spawned adapter, inserts each one, and on
// clean exit advances the watermark. On failure leaves the watermark alone.
// ---------------------------------------------------------------------------

/** True when the fault is in the event itself, so a new attempt would fail too. All other errors
 *  (locked, disk full, I/O, a config file that cannot be read) can pass. */
function isPermanentStoreError(err: unknown): boolean {
  if (err instanceof TypeError || err instanceof RangeError) return true;
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  return /^SQLITE_(CONSTRAINT|MISMATCH|TOOBIG)/.test(code);
}

async function runAdapter(
  db: Database,
  source: SourceName,
  sinceTs: number,
  untilTs: number,
  spawnFn: SpawnFn,
  logErr: (msg: string) => void,
): Promise<AdapterRun> {
  const adapter = spawnFn(source, sinceTs, untilTs);

  let events = 0;
  let notStored = 0;
  let storeError = "";
  // Accept _meta:superseded only from connectors with emitsSuperseded (claude): the signal hides events
  // and rebuilds atoms.
  const honorsSupersede = connectorMap[source]?.emitsSuperseded === true;
  try {
    for await (const line of adapter.lines) {
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        // An adapter can print a line that is not an event. Skip it.
        const msg = err instanceof Error ? err.message : String(err);
        logErr(`daemon: ${source}: bad NDJSON line: ${msg.slice(0, 80)}`);
        continue;
      }
      try {
        if (parsed && parsed._meta === "superseded") {
          // The adapter reports transcript lines that were edited away. Tombstone the copies that are
          // already stored and remake their atoms. Every poll reports the same uuids again; rows that
          // are already tombstoned do not change.
          if (honorsSupersede && Array.isArray(parsed.uuids) && parsed.uuids.length > 0) {
            const res = supersedeEvents(db, source, parsed.uuids as string[]);
            if (res.tombstoned > 0) {
              console.log(
                `[supersede] ${source}: ${res.tombstoned} edited-away event(s) tombstoned — ` +
                  `${res.atomsRemade} atom(s) remade, ${res.atomsDeleted} deleted, ` +
                  `days re-narrating: ${res.daysDirtied.join(", ") || "none"}`,
              );
            }
          }
          continue;
        }
        const evt = parsed as Event;
        if (!evt?.ts || !evt.source || !evt.type) continue;
        if (!Array.isArray(evt.subjects)) evt.subjects = [];
        if (!evt.payload) evt.payload = {};
        insertEvent(db, evt);
        // Each event starts or extends the debounce timer (30 s quiet, 5 min at most), so a burst
        // becomes one drain pass and a steady stream still gets narrated.
        if (process.env.ENGRAM_ORCHESTRATOR === "1") {
          triggerOrchestrate(db, getOrchestratorNarrate());
        }
        events += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPermanentStoreError(err)) {
          logErr(`daemon: ${source}: event skipped, it cannot be stored: ${msg}`);
          continue;
        }
        notStored += 1;
        storeError = msg;
      }
    }
    const code = await adapter.exited;
    // Without the watermark the next poll fetches the same window again. Events that are already
    // stored are skipped, so only the missing ones are added.
    if (notStored > 0) {
      return { source, events, ok: false, error: `${notStored} event(s) not stored: ${storeError}` };
    }
    if (code === 0) {
      setLastPollTs(db, source, untilTs);
      return { source, events, ok: true };
    }
    return { source, events, ok: false, error: `exit ${code}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { source, events, ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// Live tick: parallel adapter fanout, then replay, then emit progress.
// ---------------------------------------------------------------------------

async function runLiveTick(
  db: Database,
  sources: SourceName[],
  spawnFn: SpawnFn,
  replayFn: ReplayFn,
  vectorDrainFn: (db: Database) => Promise<{ embedded: number; updated: number }>,
  logErr: (msg: string) => void,
): Promise<TickResult> {
  const tickStart = nowSeconds();
  const adapterCounts: Record<string, number> = {};

  // Parallel fanout — each adapter reads its own watermark independently,
  // and they all advance (or fail) concurrently. Per-source errors don't
  // block the other sources from landing data.
  const results = await Promise.all(
    sources.map(async (source) => {
      const since = getLastPollTs(db, source) ?? 0;
      return runAdapter(db, source, since, tickStart, spawnFn, logErr);
    }),
  );

  for (const result of results) {
    adapterCounts[result.source] = result.events;
    if (!result.ok) {
      logErr(`daemon: ${result.source}: failed (${result.error ?? "unknown"}) — watermark NOT advanced`);
    }
  }

  const afterAdapters = nowSeconds();
  const replayResult = await replayFn(db, afterAdapters);

  // heatfind: embed the legos this tick just narrated (idempotent — staleOrMissing
  // returns only new/changed). try/caught so an Ollama hiccup can't break the live
  // tick; the work just retries next tick.
  try {
    const vr = await vectorDrainFn(db);
    if (vr.embedded) process.stderr.write(`[heatfind] indexed ${vr.embedded} new lego(s)\n`);
  } catch (err) {
    logErr(`[heatfind] live vector drain skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    ts: afterAdapters,
    mode: "live",
    adapters: adapterCounts,
    legos_narrated: {
      session: replayResult.sessions_narrated,
      day: replayResult.days_narrated,
      week: replayResult.weeks_narrated,
    },
    dirty_backlog_remaining: replayResult.dirty_backlog_remaining,
  };
}

// ---------------------------------------------------------------------------
// Progress emission
// ---------------------------------------------------------------------------

// Counts consecutive cycles with a dirty backlog. A lego that always fails stays dirty and is retried
// forever, without a visible sign. The third cycle in a row logs one WARN line; later cycles log
// nothing. The counter resets when the backlog is empty.
let stuckBacklogCount = 0;

/** Test hook: reset the stuck-backlog counter so each test starts clean. */
export function _resetStuckBacklogCount(): void {
  stuckBacklogCount = 0;
}

function emitProgress(
  result: TickResult,
  isTty: boolean,
  log: (msg: string) => void,
  logErr: (msg: string) => void,
) {
  if (result.dirty_backlog_remaining > 0) {
    stuckBacklogCount += 1;
    if (stuckBacklogCount === 3) {
      logErr(`WARN backlog stuck: ${result.dirty_backlog_remaining} dirty legos, ${stuckBacklogCount} cycles`);
    }
    // stuckBacklogCount > 3: already warned once, stay quiet until reset.
  } else {
    stuckBacklogCount = 0;
  }

  if (isTty) {
    const clockPart = fmtLocal(result.ts).slice(-5); // HH:MM
    const prefix =
      result.mode === "catchup" && result.catchup_day !== undefined && result.catchup_days !== undefined
        ? `catchup ${result.catchup_day}/${result.catchup_days} `
        : "";
    const adapters = Object.entries(result.adapters)
      .map(([s, n]) => `${s}=${n}`)
      .join(" ");
    const legos = result.legos_narrated;
    log(
      `[${clockPart}] ${prefix}tick: ${adapters || "(no sources)"} | ` +
        `legos: s${legos.session} d${legos.day} w${legos.week} | ` +
        `dirty: ${result.dirty_backlog_remaining}`,
    );
  } else {
    log(JSON.stringify(result));
  }
}

// Exported for test coverage — tests exercise the stuck-detector by driving
// emitProgress with synthetic TickResults rather than running the full loop.
export const _emitProgressForTest = emitProgress;

// ---------------------------------------------------------------------------
// --full catchup spam-review approval: read the agent's decision from stdin.
// ---------------------------------------------------------------------------

/** Parse one stdin line into a CatchupApproval. "ok"/"go"/"accept"/empty/non-JSON
 *  → {} (accept the proposed hide-list as-is). */
function parseApproval(line: string): CatchupApproval {
  const t = line.trim();
  if (!t || t === "ok" || t === "go" || t === "accept") return {};
  try {
    const o = JSON.parse(t);
    if (o && typeof o === "object") {
      return {
        unhide: Array.isArray(o.unhide) ? o.unhide.map(String) : undefined,
        hide: Array.isArray(o.hide) ? o.hide.map(String) : undefined,
      };
    }
  } catch { /* not JSON — accept */ }
  return {};
}

/**
 * Time limit for the --full approval pause. A caller can hold stdin open without ever sending
 * EOF, and the run would then wait forever while it holds the lock. After 30 min the proposal
 * is accepted, the same as on EOF. ENGRAM_CATCHUP_APPROVAL_TIMEOUT_MS overrides it (0 = no limit).
 */
const STDIN_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;

/** Default `--full` approval reader: resolve on the FIRST line of stdin (the agent
 *  pipes `{"unhide":[...],"hide":[...]}`), on EOF (→ accept proposal), or after the
 *  safety TIMEOUT (→ accept proposal). Never blocks forever — not on a closed
 *  stdin, and not on an `r+` FIFO that never EOFs. */
function readApprovalFromStdin(_review: CatchupReview): Promise<CatchupApproval> {
  return new Promise<CatchupApproval>((resolve) => {
    let buf = "";
    let settled = false;
    const stdin = process.stdin;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (val: CatchupApproval) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      try { stdin.pause(); } catch {}
      resolve(val);
    };
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) done(parseApproval(buf.slice(0, nl)));
    };
    const onEnd = () => done(parseApproval(buf));
    const timeoutMs = Number(process.env.ENGRAM_CATCHUP_APPROVAL_TIMEOUT_MS ?? STDIN_APPROVAL_TIMEOUT_MS);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => done({}), timeoutMs);
    }
    try {
      stdin.resume();
      stdin.on("data", onData);
      stdin.on("end", onEnd);
    } catch {
      done({});
    }
  });
}

// Catchup: one adapter call per source for the full window (bounded below by the source's
// watermark, if any), then one narration pass over everything.

async function runCatchup(
  db: Database,
  sources: SourceName[],
  catchupDays: number,
  realStart: number,
  spawnFn: SpawnFn,
  replayFn: ReplayFn,
  log: (msg: string) => void,
  logErr: (msg: string) => void,
  full: boolean = false,
  catchupOpts: { userEmails?: string[]; readApproval?: (review: CatchupReview) => Promise<CatchupApproval>; vectorDrainFn?: (db: Database) => Promise<{ embedded: number; updated: number }> } = {},
): Promise<TickResult> {
  const wallStart = Date.now();
  const catchupStart = realStart - catchupDays * 86400;
  const catchupEnd = realStart;

  log(
    JSON.stringify({
      event: "catchup_start",
      mode: "batch_prefetch",
      full,
      days: catchupDays,
      from_ts: catchupStart,
      from_iso: fmtLocal(catchupStart),
      to_ts: catchupEnd,
      to_iso: fmtLocal(catchupEnd),
    }),
  );

  // --full: copy the DB first, as a recovery point. The wipe waits until the hide-list is approved
  // (below), so the final decisions apply when rehydrate rebuilds the window. raw_events are
  // append-only and stay as they are.
  if (full) {
    const dbPath = db.filename;
    // bun:sqlite returns ":memory:" (truthy) for an in-memory DB and "" for an
    // unnamed/anonymous one — guard BOTH; neither has a real file to snapshot,
    // so a wipe would be unrecoverable.
    if (!dbPath || dbPath === ":memory:") {
      throw new Error(
        "catchup --full: refusing to wipe an in-memory/unnamed DB (no snapshot possible)",
      );
    }
    // A full UTC timestamp, not only the date: a second --full on the same day must not overwrite
    // the first copy, which is the only one from before the wipe.
    const snapStamp = new Date().toISOString().replace(/[:.]/g, "-"); // e.g. 2030-01-31T14-23-45-123Z
    const snapPath = `${dbPath}.pre-full-${snapStamp}`;
    try {
      // Not a file copy: while another process reads the DB, recent writes exist only in the WAL file.
      db.run("VACUUM INTO ?", [snapPath]);
      makePrivate(snapPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `catchup --full: DB snapshot → ${snapPath} failed (${msg}); refusing to wipe`,
      );
    }
    log(JSON.stringify({ event: "catchup_full_snapshot", path: snapPath }));
  }

  // Run all adapters in parallel. Each reads from its own watermark up to catchupEnd, but never
  // from before catchupStart, so a fresh DB does not fetch its whole history.
  const adapterCounts: Record<string, number> = {};
  {
    const adapterResults = await Promise.all(
      sources.map(async (src) => {
        const since = getLastPollTs(db, src) ?? 0;
        // --full ignores the watermark so the whole window is fetched again. A normal catchup keeps it.
        const effectiveSince = full ? catchupStart : Math.max(since, catchupStart);
        log(
          JSON.stringify({
            event: "catchup_fetch_start",
            source: src,
            since: effectiveSince,
            until: catchupEnd,
          }),
        );
        const result = await runAdapter(db, src, effectiveSince, catchupEnd, spawnFn, logErr);
        log(
          JSON.stringify({
            event: "catchup_fetch_done",
            source: src,
            events: result.events,
            ok: result.ok,
            ...(result.error ? { error: result.error } : {}),
          }),
        );
        return result;
      }),
    );

    const totalEvents = adapterResults.reduce((sum, r) => sum + r.events, 0);
    for (const r of adapterResults) {
      adapterCounts[r.source] = r.events;
      if (!r.ok) {
        logErr(`daemon: ${r.source}: catchup failed (${r.error ?? "unknown"}) — watermark NOT advanced`);
      }
    }
    log(
      JSON.stringify({
        event: "catchup_events_ingested",
        total: totalEvents,
        by_source: adapterCounts,
      }),
    );
  }

  // --full only: score the stored gmail of the window, print the proposed hide-list, wait for the
  // approval, then apply the final hide set. When there is nothing to review, continue at once.
  if (full) {
    const review = scoreGmailReview(db, {
      catchupStart,
      catchupEnd,
      catchupDays,
      userEmails: catchupOpts.userEmails ?? [],
      now: realStart,
    });
    // Never re-propose a sender that is already hidden: scanGmailFromDb does not filter them.
    const existingKeys = new Set(getFilterRules(loadConfig()).map(ruleKey));
    const isNew = (r: CatchupReviewRow) =>
      !existingKeys.has(ruleKey({ source: r.source, match: r.match, added_ts: 0 }));
    review.auto_hidden = review.auto_hidden.filter(isNew);
    review.borderline = review.borderline.filter(isNew);

    if (review.auto_hidden.length > 0 || review.borderline.length > 0) {
      log(JSON.stringify({ event: "catchup_scanning", note: "scoring stored gmail for the rebuild window — review coming" }));
      // Agent payload: flagged rows by name; the internal `match` is not emitted.
      const strip = (r: CatchupReviewRow) => ({ source: r.source, name: r.name, score: r.score, count: r.count, sample_subject: r.sample_subject });
      log(JSON.stringify({
        event: "catchup_review",
        total_messages: review.total_messages,
        auto_hidden: review.auto_hidden.map(strip),
        borderline: review.borderline.map(strip),
      }));
      // Pause HERE for the agent's decision (default: one JSON line from stdin),
      // then continue — no second command.
      const approval = await (catchupOpts.readApproval ?? readApprovalFromStdin)(review);
      const rows = finalHideRows(review, approval);
      if (rows.length > 0) {
        const rules: FilterRule[] = rows.map((r) => ({
          source: r.source,
          match: r.match,
          added_ts: realStart,
          reason: "catchup-review",
        }));
        await addFilterRules(rules);
        invalidateFilterRuleCache(); // SAME process — drop the cache so rehydrate sees the new hides
      }
      log(JSON.stringify({ event: "catchup_review_applied", hidden: rows.length }));
    }
  }

  // --full: delete the window's legos now, after the review is applied, and rebuild the placeholders
  // from raw_events under the final hide rules. This also removes placeholders that the fetch created
  // for senders that are now hidden. rehydrate is idempotent and opens its own transaction.
  if (full) {
    // Move the lower bound down to local midnight. catchupStart is a moment in the middle of a day;
    // without this, the atoms from before it (and that day's summary) would keep their old text. The
    // morning's raw events are already stored, so no wider fetch is needed.
    const wipeStart = tsAtLocalMidnight(dateStrOf(catchupStart));
    // Delete the window's vectors too. This must run before the legos are deleted, because it finds
    // them by coord. The next drain embeds the rebuilt window.
    const deletedVectors = vectorsTableExists(db)
      ? db
          .prepare(`DELETE FROM lego_vectors WHERE coord IN (SELECT coord FROM legos WHERE start_ts >= ? AND start_ts < ?)`)
          .run(wipeStart, catchupEnd).changes
      : 0;
    const del = db
      .prepare(`DELETE FROM legos WHERE start_ts >= ? AND start_ts < ?`)
      .run(wipeStart, catchupEnd);
    log(
      JSON.stringify({
        event: "catchup_full_wipe",
        deleted_legos: del.changes,
        deleted_vectors: deletedVectors,
        from_ts: wipeStart,
        to_ts: catchupEnd,
      }),
    );
    const rh = rehydrate(db, { since: wipeStart, until: catchupEnd });
    log(
      JSON.stringify({
        event: "catchup_full_rehydrate",
        events_processed: rh.eventsProcessed,
        legos_created: rh.legosCreated,
        duration_ms: rh.durationMs,
      }),
    );
  }

  // One replay pass: create the new legos and narrate the dirty ones, within the replay budget.
  log(JSON.stringify({ event: "catchup_replay_start" }));
  const replayResult = await replayFn(db, catchupEnd, catchupStart);
  log(
    JSON.stringify({
      event: "catchup_replay_done",
      events_processed: replayResult.events_processed,
      sessions_narrated: replayResult.sessions_narrated,
      days_narrated: replayResult.days_narrated,
      weeks_narrated: replayResult.weeks_narrated,
      dirty_backlog_remaining: replayResult.dirty_backlog_remaining,
    }),
  );

  // heatfind: embed everything this catchup just (re)narrated — one pass, idempotent
  // (staleOrMissing returns only the new/changed legos). Outside any narration txn;
  // an Ollama hiccup logs and is retried next live tick, never breaks catchup.
  try {
    const vd = catchupOpts.vectorDrainFn ?? ((d: Database) => drainVectors(d));
    const vr = await vd(db);
    log(JSON.stringify({ event: "catchup_vectors_indexed", embedded: vr.embedded, updated: vr.updated }));
  } catch (err) {
    logErr(`[heatfind] catchup vector drain skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  const wallElapsedSec = Math.round((Date.now() - wallStart) / 1000);
  log(JSON.stringify({ event: "catchup_done", wall_elapsed_sec: wallElapsedSec }));

  return {
    ts: catchupEnd,
    mode: "catchup",
    catchup_day: catchupDays,
    catchup_days: catchupDays,
    adapters: adapterCounts,
    legos_narrated: {
      session: replayResult.sessions_narrated,
      day: replayResult.days_narrated,
      week: replayResult.weeks_narrated,
    },
    dirty_backlog_remaining: replayResult.dirty_backlog_remaining,
  };
}

// ---------------------------------------------------------------------------
// Main driver (injectable)
// ---------------------------------------------------------------------------

export async function runDaemon(opts: RunDaemonOptions): Promise<TickResult[]> {
  const daemonCfg = getDaemonConfig(opts.config);
  const pollInterval = opts.pollIntervalSec ?? daemonCfg.poll_interval_sec;
  const catchupDays = opts.catchupDays ?? 0;
  const full = opts.full ?? false;
  const userEmails = resolveUserEmails(opts.config);
  const spawnFn = opts.spawnFn ?? defaultSpawn;
  const replayFn = opts.replayFn ?? defaultReplay;
  // Which narrator catchup uses: an explicit catchupReplayFn, else an injected replayFn (tests),
  // else the real catchupReplay.
  const catchupReplayFn = opts.catchupReplayFn ?? opts.replayFn ?? catchupReplay;
  const vectorDrainFn = opts.vectorDrainFn ?? ((d: Database) => drainVectors(d));
  const log = opts.log ?? ((m: string) => console.log(m));
  const logErr = opts.logErr ?? ((m: string) => console.error(m));
  const isTty = opts.isTty ?? Boolean(process.stdout.isTTY);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const realNow = opts.realNowSec ?? (() => Math.floor(Date.now() / 1000));
  const maxTicks = opts.maxTicks ?? Number.POSITIVE_INFINITY;
  // Lockfile: only manage it when an explicit path is injected (tests) or when
  // called from main() which pre-validates and passes the real path. The default
  // production path is handled in main() before calling runDaemon.
  const lockPath = opts.lockPath;
  let cleanupLock = () => {};
  if (lockPath) {
    writeFileSync(lockPath, String(process.pid));
    cleanupLock = () => { try { unlinkSync(lockPath); } catch {} };
    process.on("exit", cleanupLock);
  }

  try {

  // Detect enabled sources ONCE per daemon startup. Config is not re-read mid-run.
  const sources = enabledSources(opts.config);

  const allResults: TickResult[] = [];

  // -------------------------------------------------------------------------
  // Catchup (optional): one fetch, one replay pass.
  // -------------------------------------------------------------------------
  if (catchupDays > 0) {
    // Turn off the live trigger during catchup. Otherwise the inserts from the fetch could start a
    // second drain that runs at the same time and narrates days out of order. Cleared in finally.
    setCatchupInProgress(true);
    try {
      const catchupResult = await runCatchup(
        opts.db,
        sources,
        catchupDays,
        realNow(),
        spawnFn,
        catchupReplayFn,
        log,
        logErr,
        full,
        { userEmails, readApproval: opts.readApproval, vectorDrainFn },
      );
      allResults.push(catchupResult);
      // Don't emitProgress — catchup already logs its own structured events.
    } finally {
      setCatchupInProgress(false);
    }
  }

  // -------------------------------------------------------------------------
  // Live phase: real clock, parallel adapter fanout, sleep between ticks.
  // -------------------------------------------------------------------------
  let liveTicks = 0;
  while (liveTicks < maxTicks) {
    const result = await runLiveTick(opts.db, sources, spawnFn, replayFn, vectorDrainFn, logErr);
    allResults.push(result);
    emitProgress(result, isTty, log, logErr);
    liveTicks += 1;
    if (liveTicks >= maxTicks) break;
    await sleep(pollInterval * 1000);
  }

  return allResults;

  } finally {
    cleanupLock();
  }
}

// ---------------------------------------------------------------------------
// CLI entry (only runs when invoked directly)
// ---------------------------------------------------------------------------

function parseFlag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return undefined;
  return v;
}

async function main() {
  // Load `~/.engram/.env` BEFORE loadConfig() / warmup / anything else that
  // reads env. Shell env wins; the file is just a fallback for users who
  // installed via install.sh and don't want to touch their shell rc.
  loadDotEnv();

  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(`engram daemon — ingest + narrate in a poll loop

Usage:
  bun scripts/daemon.ts [--catchup <days>] [--full] [--interval <seconds>]
  engram daemon [--catchup <days>] [--full] [--interval <seconds>]

Flags:
  --catchup <N>    Batch-pre-fetch N days of history (one adapter call per source), then go live
  --full           With --catchup: full-redo rebuild, ONE continuous process. Snapshots the DB,
                   fetches the WHOLE window (bypassing watermarks), scores the window's stored
                   Gmail and EMITS the proposed spam hide-list inline (a \`catchup_review\` NDJSON
                   line on stdout), then PAUSES for the agent's approval on stdin
                   (\`{"unhide":[...],"hide":[...]}\`, or a blank line to accept as-is). It then
                   wipes + re-narrates the window under the approved hides. raw events are kept.
                   Defaults structured progress NDJSON on.
  --interval <N>   Live-mode poll interval in seconds (default: 300). Ignored during catchup.
  --help           Print this help`);
    process.exit(0);
  }

  const LOCKFILE = join(homedir(), ".engram", "daemon.lock");

  // ---- Fault isolation: never die silently. -------------------------------
  // Without these handlers the daemon can end without a log line: on SIGHUP (terminal closed), on
  // SIGPIPE (the reader of stdout ended) or on an unhandled rejection in replay(). The lockfile would
  // then stay too, because process.on("exit") does not fire when a signal ends the process.
  const shutdownStart = Date.now();
  let shuttingDown = false;
  const gracefulShutdown = (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const elapsed = Math.round((Date.now() - shutdownStart) / 1000);
    process.stderr.write(`daemon: shutting down (${reason}) after ${elapsed}s runtime\n`);
    // Cancel any pending orchestrator debounce timers. An in-flight drain
    // continues (clearTriggers doesn't abort it — process.exit below will).
    // Next daemon startup picks up uncommitted dirty legos via the standard
    // triggerOrchestrate path. Safe to call even when ENGRAM_ORCHESTRATOR is
    // off; module-state will just be empty no-ops.
    try { clearTriggers(); } catch {}
    try { unlinkSync(LOCKFILE); } catch {}
    process.exit(exitCode);
  };

  // Ignore SIGPIPE entirely — if tee or a downstream consumer dies, we keep
  // running. Subsequent writes to a broken pipe will throw EPIPE which we
  // already catch via fs.writeFileSync try/catch in the lockfile cleanup.
  process.on("SIGPIPE", () => { /* ignored */ });
  process.on("SIGHUP", () => gracefulShutdown("SIGHUP (terminal closed?)", 129));
  process.on("SIGINT", () => gracefulShutdown("SIGINT", 130));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM", 143));

  process.on("uncaughtException", (err) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`daemon: uncaughtException: ${msg}\n`);
    gracefulShutdown(`uncaughtException: ${err instanceof Error ? err.message : String(err)}`, 2);
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    process.stderr.write(`daemon: unhandledRejection: ${msg}\n`);
    gracefulShutdown(`unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`, 2);
  });
  // -------------------------------------------------------------------------

  if (existsSync(LOCKFILE)) {
    const existingPid = parseInt(readFileSync(LOCKFILE, "utf8").trim(), 10);
    let stillAlive = false;
    if (!Number.isNaN(existingPid)) {
      try {
        process.kill(existingPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
    }
    if (stillAlive) {
      console.error(`another daemon is running (pid=${existingPid}). If this is wrong, remove ${LOCKFILE} manually.`);
      process.exit(1);
    } else {
      try { unlinkSync(LOCKFILE); } catch {}
    }
  }

  const db = openDb(defaultDbPath());
  clearNarrating(db); // clear any "narrating" pointer a previous crash stranded
  const config = loadConfig();

  // Propagate config.model to env so callOllama picks it up. Explicit
  // ENGRAM_MODEL in shell still wins (user intent).
  if (!process.env.ENGRAM_MODEL) {
    process.env.ENGRAM_MODEL = config.model;
  }

  // Warmup Ollama so Metal kernels compile before first narration.
  // Soft-fail: daemon continues so ingestion works, but log LOUDLY with
  // an actionable message. Narration will fail until Ollama is reachable.
  const { warmupOllama } = await import("../src/narrate/ollama");
  console.error(JSON.stringify({ event: "llm_warmup_start", model: process.env.ENGRAM_MODEL }));
  try {
    const { ms } = await warmupOllama();
    console.error(JSON.stringify({ event: "llm_warmup_done", ms }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({
      event: "llm_warmup_failed",
      error: msg,
      host: process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
      model: process.env.ENGRAM_MODEL,
      hint: "Start Ollama (`ollama serve`) and ensure the configured model is pulled. Ingestion will continue; narration will fail until this is resolved.",
    }));
  }

  const catchupFlag = parseFlag("catchup");
  const intervalFlag = parseFlag("interval");
  const full = process.argv.includes("--full");
  const daemonCfg = getDaemonConfig(config);

  let catchupDays = catchupFlag ? parseInt(catchupFlag, 10) : 0;
  const pollIntervalSec = intervalFlag ? parseInt(intervalFlag, 10) : daemonCfg.poll_interval_sec;

  // --full is a DESTRUCTIVE full-redo (it wipes the window's legos). Require an
  // EXPLICIT --catchup <N> — checked against the raw flag BEFORE the auto-catchup
  // override below sets catchupDays — so `--full` can never ride the silent
  // >10-min-stale auto-catchup into an unintended wipe.
  if (full && !catchupFlag) {
    console.error("engram daemon: --full requires an explicit --catchup <N> (refusing to wipe on an auto-catchup).");
    process.exit(1);
  }


  // --full defaults structured progress NDJSON on (only if unset) so the
  // chronological day-by-day rebuild is watchable via a tail / the web UI.
  // makeProgressNdjsonSink() reads this env var at catchupReplay time.
  if (full && !process.env.ENGRAM_PROGRESS_NDJSON) {
    process.env.ENGRAM_PROGRESS_NDJSON = join(homedir(), ".engram", "catchup-progress.ndjson");
    console.error(`engram daemon · --full: progress NDJSON → ${process.env.ENGRAM_PROGRESS_NDJSON}`);
  }

  // --trace (TESTING-ONLY, off by default): dump each narration's literal input
  // (system+user prompt) + raw output to an NDJSON file for later reading. Not a
  // production feature — purely for evaluating narration quality during testing.
  if (process.argv.includes("--trace") && !process.env.ENGRAM_NARRATE_TRACE) {
    // Not in /tmp: the trace holds the full text of private events.
    const tracePath = join(homedir(), ".engram", `narrate-trace-${Date.now()}.ndjson`);
    process.env.ENGRAM_NARRATE_TRACE = tracePath;
    console.error(`engram daemon · --trace: narration input/output → ${tracePath}`);
  }

  const sources = enabledSources(config);

  // Auto-catchup: if the user didn't pass --catchup and at least one source
  // has a watermark that is more than AUTO_CATCHUP_GAP_SEC behind real wall
  // time, roll forward automatically. Rationale: the daemon is meant to be
  // always-on; when it restarts (or the machine wakes from sleep, etc), we
  // should close the gap rather than silently miss everything that happened
  // while the daemon was down.
  const AUTO_CATCHUP_GAP_SEC = 600;   // 10 min — smaller gaps handled by the next live poll
  const AUTO_CATCHUP_MAX_DAYS = 30;   // safety cap in case a watermark is ancient
  let autoCatchupReason = "";
  if (catchupDays === 0 && sources.length > 0) {
    const realNow = Math.floor(Date.now() / 1000);
    const watermarks = sources
      .map((s) => ({ source: s, ts: getLastPollTs(db, s) ?? 0 }))
      .filter((w) => w.ts > 0);
    if (watermarks.length > 0) {
      const oldest = watermarks.reduce((a, b) => (a.ts < b.ts ? a : b));
      const gapSec = realNow - oldest.ts;
      if (gapSec > AUTO_CATCHUP_GAP_SEC) {
        const autoDays = Math.min(AUTO_CATCHUP_MAX_DAYS, Math.ceil(gapSec / 86400) + 1);
        catchupDays = autoDays;
        const gapH = (gapSec / 3600).toFixed(1);
        autoCatchupReason = ` · auto-catchup=${autoDays}d (oldest watermark [${oldest.source}] ${gapH}h stale)`;
      }
    }
  }

  console.error(
    `engram daemon · interval=${pollIntervalSec}s · sources=[${sources.join(",") || "none"}]` +
      (catchupDays > 0
        ? (autoCatchupReason || ` · catchup=${catchupDays}d (${full ? "FULL-REDO: watermark-bypass + window wipe" : "batch-pre-fetch"})`)
        : ""),
  );

  await runDaemon({
    db,
    config,
    catchupDays,
    full,
    pollIntervalSec,
    lockPath: LOCKFILE,
  });
}

// Only execute main() when this file is the entrypoint — importers (tests)
// should NOT trigger the infinite poll loop.
if (import.meta.main) {
  main().catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`daemon: fatal: ${msg}`);
    process.exit(2);
  });
}
