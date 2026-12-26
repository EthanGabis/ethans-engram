// Narrator wrapper — bridges the orchestrator's NarrateFn contract to the
// existing production narrators (`narrateAtomGrain` + `defaultNarrate`).
//
// The orchestrator drainer hands us a lego + db; we build the prompt input
// the production narrator expects (timeline, priorText, identity, etc.) and
// call it. Result gets adapted back to the orchestrator's NarrateResponse.

import type { Database } from "bun:sqlite";
import { NOT_SUPERSEDED_SQL } from "../events/predicates";
import { createHash } from "node:crypto";
import type { Atom, Event, UserIdentity } from "../types";
import type { NarrateFn, NarrateRequest, NarrateResponse } from "./drain";
import type { LegoRow } from "./lego";
import { getLegoByCoord, markFailed, transitionToDirty } from "./lego";
import { serializeClusterCoord } from "./coord";
import { narrateAtomGrain } from "../narrate/narrate-atom-grain";
import {
  defaultNarrate as productionNarrate,
  buildTimelineForGrain,
} from "../replay/service";
import type { RenderContext } from "../render/timeline";
import { fmtLocalHM } from "../clock";
import { notesAt } from "../db/notes";
import { loadUserMarkdown } from "../identity";
import { computeDayTree, type AtomInput, type DPTree } from "./tree-clustering";
import type { NarratingSignal } from "./narrating-signal";

// ---------------------------------------------------------------------------
// Fractal-clusters feature flag (spec 2026-05-27).
//
// When `ENGRAM_FRACTAL_CLUSTERS=1`, day-grain narration runs a recursive
// handler that:
//   1. Computes the DP tree over the day's atoms (time-window query).
//   2. Walks the tree bottom-up. For each cluster: compares atom-set
//      fingerprint to any existing cluster lego at the same coord. Match →
//      reuse content (no LLM call). Mismatch → narrate the cluster, upsert
//      the lego with state='done'.
//   3. After the walk, sweeps stale clusters in the day's window (orphan
//      cleanup — replaces reconcile-clusters' old cleanup pass).
//   4. Computes the day's child fingerprint; if it matches the stored value,
//      skips re-narration and returns existing content.
//   5. Otherwise narrates the day from completed direct children.
//
// Single-pass: no convergence dance, no orphan parent_coord refs. Each
// cluster's upsert is one SQL write; fingerprint reuse keeps re-drains cheap.
//
// When the flag is OFF, narrateNonAtom falls through to the original
// buildTimelineForGrain + productionNarrate path for every grain.
// ---------------------------------------------------------------------------

const MIN_TIMELINE_CHARS = 50;

// ---------------------------------------------------------------------------
// Progress events (catchup day-by-day, 2026-06-03).
//
// Emitted by the day handler (item_done / cluster_done) and the drain loop
// (day_start / day_done) so a live consumer (the web UI NDJSON sink) can watch
// each cluster build atom-by-atom in chronological order. The stream per day:
//   day_start → item_done(c₁ atoms, asc) → cluster_done(c₁) →
//   item_done(c₂ atoms) → cluster_done(c₂) → … → day_done → (next day) → weeks
// All emission is OPTIONAL — `onProgress` is undefined unless wired (and it is
// only wired for catchup behind ENGRAM_PROGRESS_NDJSON). No behavior change
// when absent.
// ---------------------------------------------------------------------------

export type GrainEvent =
  | { kind: "day_start";    coord: string; start_ts: number; end_ts: number }
  | { kind: "item_done";    coord: string; grain: "atom"; parent_coord: string | null; summary: string; start_ts: number; end_ts: number }
  | { kind: "cluster_done"; coord: string; parent_coord: string; summary: string; start_ts: number; end_ts: number }
  | { kind: "day_done";     coord: string; summary: string; start_ts: number; end_ts: number };

/** Wrapper config — what the orchestrator-driven narrator needs to know. */
export interface NarratorWrapperOpts {
  /** Stub non-atom grains with deterministic output instead of calling Ollama.
   *  Used by smoke tests to validate cascade behavior without LLM cost. */
  stubNonAtom?: boolean;
  /** Stub ALL grains (including atom) — for hermetic unit tests that need no
   *  Ollama dependency. Atom narration is the only path that always hits the
   *  real LLM otherwise. */
  stubAll?: boolean;
  /** Optional progress sink — receives item_done/cluster_done as the day
   *  handler walks the cluster tree (catchup day-by-day). Undefined → silent.
   *  Threaded into narrateNonAtom → narrateDayRecursive → walkCluster. */
  onProgress?: (ev: GrainEvent) => void;
  /** Catchup narrates leaf atoms inside the day walk, cluster-by-cluster.
   *  LIVE leaves them to the atom-grain drain phase. Default false → LIVE
   *  behavior (day tree built from state='done' atoms only; the walk re-parents
   *  done atoms and NEVER narrates in the walk). When true (catchup), the day
   *  tree includes any non-'failed' atom and the walk narrates pending leaves.
   *  Tying narration-in-walk to this flag keeps LIVE behaviorally UNCHANGED: a
   *  pending atom near local midnight is never narrated+closed early by the day
   *  close (which would split a later straggler into a new next-day atom). */
  narrateLeaves?: boolean;
  /** Optional live-watch signal (R5, 2026-06-03). Publishes the coord currently
   *  narrating to system_state['narrating'] for the brain-view UI. The wrapper
   *  calls `set(coord, grain)` immediately before EACH physical narration (atom,
   *  cluster, day, week) and `clear()` in a `finally`. Undefined → no-op, which
   *  is the LIVE/test default (only catchup wires it via the daemon). */
  signal?: NarratingSignal;
}

/** Build a NarrateFn the orchestrator can use. */
export function createNarratorWrapper(opts: NarratorWrapperOpts = {}): NarrateFn {
  // The journal-keeper identity (markdown USER block) is hydrated ONCE per
  // wrapper+db, not per node. A wrapper instance narrates a whole drain backlog
  // against one db, so we lazily resolve `loadUserMarkdown(db)` on the first
  // container narration and reuse it. `req.userContext` (threaded by the
  // orchestrate entry / drainer) takes precedence when present so explicit
  // overrides still win; otherwise we load from identity. This is the fix for
  // the bug where the 3 container narrate sites hardcoded `userContext:
  // undefined`, so "Ethan Gabis" never reached the day/cluster/week USER block
  // even though the atom path already got identity via `opts.user`.
  let cachedUserContext: string | undefined;
  let userContextLoaded = false;
  const resolveUserContext = (db: Database, req: NarrateRequest): string | undefined => {
    if (typeof req.userContext === "string" && req.userContext.length > 0) {
      return req.userContext;
    }
    if (!userContextLoaded) {
      cachedUserContext = loadUserMarkdown(db) ?? undefined;
      userContextLoaded = true;
    }
    return cachedUserContext;
  };

  return async (req: NarrateRequest): Promise<NarrateResponse> => {
    const { lego, db } = req;
    const identity = req.identity as UserIdentity | undefined;

    if (opts.stubAll) {
      return stubNarrate(lego);
    }

    if (lego.grain === "atom") {
      return await narrateAtom(db, lego, identity, opts.signal);
    }

    if (opts.stubNonAtom) {
      return stubNarrate(lego);
    }

    const userContext = resolveUserContext(db, req);
    return await narrateNonAtom(db, lego, identity, userContext, opts.onProgress, opts.narrateLeaves, opts.signal);
  };
}

// ---------------------------------------------------------------------------
// Atom narration — calls production narrateAtomGrain.
// ---------------------------------------------------------------------------

async function narrateAtom(
  db: Database,
  lego: LegoRow,
  identity: UserIdentity | undefined,
  signal?: NarratingSignal,
): Promise<NarrateResponse> {
  const t0 = Date.now();

  const stats = lego.stats ? JSON.parse(lego.stats) : {};
  const eventIds: number[] = stats.event_ids ?? [];
  if (eventIds.length === 0) {
    return { ok: false, content: "", summary: "", elapsedMs: Date.now() - t0, raw: "no event_ids in stats" };
  }

  const placeholders = eventIds.map(() => "?").join(",");
  const rows = db.query(
    `SELECT id, ts, source, type, payload, references_json, active
     FROM raw_events WHERE id IN (${placeholders}) AND ${NOT_SUPERSEDED_SQL} ORDER BY ts`
  ).all(...eventIds) as Array<{
    id: number; ts: number; source: string; type: string;
    payload: string; references_json: string | null; active: number | null;
  }>;

  const subjectRows = db.query(
    `SELECT event_id, subject_id, subject_kind, subject_role
     FROM event_subjects WHERE event_id IN (${placeholders})`
  ).all(...eventIds) as Array<{ event_id: number; subject_id: string; subject_kind: string; subject_role: string }>;
  const subjectsByEvent = new Map<number, import("../types").Subject[]>();
  for (const sr of subjectRows) {
    if (!subjectsByEvent.has(sr.event_id)) subjectsByEvent.set(sr.event_id, []);
    subjectsByEvent.get(sr.event_id)!.push({ id: sr.subject_id, kind: sr.subject_kind, role: sr.subject_role as any });
  }

  const events: Event[] = rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    source: r.source,
    type: r.type,
    payload: JSON.parse(r.payload),
    subjects: subjectsByEvent.get(r.id) ?? [],
    references: r.references_json ? JSON.parse(r.references_json) : undefined,
    active: r.active === null ? undefined : !!r.active,
  }));

  if (events.length === 0) {
    return { ok: false, content: "", summary: "", elapsedMs: Date.now() - t0, raw: "raw events not found by id" };
  }

  const atom: Atom = {
    coord: lego.coord,
    source: events[0]!.source,
    scope_key: lego.scope_key ?? "",
    start_ts: lego.start_ts,
    end_ts: lego.end_ts,
    event_ids: eventIds,
    state: "closed",
    voice: "active",
  };

  signal?.set(lego.coord, "atom");
  let result: Awaited<ReturnType<typeof narrateAtomGrain>>;
  try {
    result = await narrateAtomGrain(db, atom, events, {
      user: identity,
    });
  } finally {
    signal?.clear();
  }

  if (!result.ok) {
    return {
      ok: false, content: "", summary: "", elapsedMs: Date.now() - t0,
      raw: `narrateAtomGrain failed: ${result.failureKind ?? "unknown"}${result.failureMessage ? " — " + result.failureMessage : ""}`,
      permanent: result.permanent === true,
    };
  }

  return {
    ok: true,
    content: result.content ?? "",
    summary: result.summary ?? "",
    elapsedMs: Date.now() - t0,
  };
}

// ---------------------------------------------------------------------------
// Non-atom narration dispatcher.
// ---------------------------------------------------------------------------

async function narrateNonAtom(
  db: Database,
  lego: LegoRow,
  identity: UserIdentity | undefined,
  userContext: string | undefined,
  onProgress?: (ev: GrainEvent) => void,
  narrateLeaves?: boolean,
  signal?: NarratingSignal,
): Promise<NarrateResponse> {
  const t0 = Date.now();

  // Day-grain: recursive cluster handler narrates clusters bottom-up then
  // narrates the day. Single-pass, no convergence.
  if (lego.grain === "day") {
    return await narrateDayRecursive(db, lego, identity, userContext, onProgress, narrateLeaves, signal);
  }

  // Cluster sessions are direct-write by the day handler. A dirty session
  // reaching the drainer means the day handler hasn't run yet OR the
  // cluster was orphaned. Safe to drop — next day re-narrate rebuilds.
  if (lego.grain === "session") {
    console.warn(`[narrator-wrapper] dirty session ${lego.coord} reached drainer; deleting (clusters are direct-write)`);
    return { ok: true, content: "", summary: "", abandoned: true, elapsedMs: Date.now() - t0 };
  }

  // Legacy path — unchanged (week grain only).
  const renderCtx: RenderContext = {
    user: identity,
  };
  const stats = lego.stats ? JSON.parse(lego.stats) : {};
  const timeline = buildTimelineForGrain(
    db,
    {
      coord: lego.coord,
      grain: lego.grain as "session" | "day" | "week",
      start_ts: lego.start_ts,
      end_ts: lego.end_ts,
      stats,
    },
    renderCtx,
  );

  if (!timeline || timeline.trim().length < MIN_TIMELINE_CHARS) {
    return {
      ok: false,
      content: "",
      summary: "",
      elapsedMs: Date.now() - t0,
      raw: `abandoned: empty timeline (${timeline?.length ?? 0} chars, < ${MIN_TIMELINE_CHARS})`,
      abandoned: true,
    };
  }

  signal?.set(lego.coord, lego.grain);
  let response: Awaited<ReturnType<typeof productionNarrate>>;
  try {
    response = await productionNarrate({
      grain: lego.grain as "session" | "day" | "week",
      coord: lego.coord,
      timeline,
      priorText: "",
      identity,
      userContext,
    });
  } finally {
    signal?.clear();
  }

  return {
    ok: response.ok,
    content: response.content,
    summary: response.summary,
    elapsedMs: response.elapsedMs,
    raw: response.raw,
  };
}

// ---------------------------------------------------------------------------
// Recursive day-grain handler (FRACTAL_CLUSTERS=1).
//
// Single-pass narration of an entire day's cluster tree:
//   atoms (already narrated) → bottom-up walk → cluster narrations →
//   day narration. No multi-pass convergence; no orphan parent_coord refs.
//
// Fingerprint reuse: each cluster's `stats.atom_fingerprint` is the sha1
// of its sorted atom coords (first 16 hex chars). The day's
// `stats.child_fingerprint` is the sha1 of its sorted child
// `coord:atom_fingerprint` pairs. Matching fingerprint → skip the LLM call
// for that lego (the content is already correct).
// ---------------------------------------------------------------------------

// Transient-fault belt for multi-hour catchups (2026-07-02): narrateAtom's
// internal MAX_RETRIES covers validator misses (parse/schema/cite) only — a
// TRANSPORT error (Ollama timeout/reset under GPU load) surfaced as !ok once
// and permanently failed the atom mid-walk (17 atoms on a 3h run, retry_count
// 0). Three spaced attempts before the caller may markFailed; still serial.
async function narrateAtomRetrying(
  db: Database,
  lego: LegoRow,
  identity: UserIdentity | undefined,
  signal?: NarratingSignal,
): Promise<NarrateResponse> {
  let res = await narrateAtom(db, lego, identity, signal);
  for (const waitMs of [3000, 10000]) {
    if (res.ok || res.permanent) break; // a permanent failure never recovers
    await new Promise((r) => setTimeout(r, waitMs));
    res = await narrateAtom(db, lego, identity, signal);
  }
  return res;
}

async function narrateDayRecursive(
  db: Database,
  dayLego: LegoRow,
  identity: UserIdentity | undefined,
  userContext: string | undefined,
  onProgress?: (ev: GrainEvent) => void,
  narrateLeaves: boolean = false,
  signal?: NarratingSignal,
): Promise<NarrateResponse> {
  const t0 = Date.now();

  // 1. Pull atoms for this day's window (time-based; invariant under reshape).
  //    Catchup day-by-day (2026-06-03): when narrateLeaves is TRUE (catchup),
  //    the day handler runs BEFORE its atoms are narrated, so we build the tree
  //    from every atom that WILL be narrated (any non-'failed' state). A
  //    'failed' atom is a real error the walk can't fix — excluding it keeps
  //    cluster boundaries identical to a clean run.
  //
  //    When narrateLeaves is FALSE (LIVE), use the ORIGINAL state='done' query:
  //    a still-pending atom (e.g. a gap-atom whose last event landed within
  //    gap_sec of local midnight while the day already closed) is NOT in the
  //    tree at all. The walk therefore never narrates+closes it early — leaving
  //    it for the atom-grain drain phase, and letting a later straggler within
  //    its gap window EXTEND the same atom rather than split into a next-day
  //    atom. This fully restores pre-patch LIVE behavior (premise: LIVE
  //    unchanged).
  const atomStateClause = narrateLeaves ? "state != 'failed'" : "state = 'done'";
  const atomRows = db.query(
    `SELECT coord, start_ts, end_ts FROM legos
     WHERE grain='atom' AND ${atomStateClause}
       AND start_ts >= ? AND start_ts < ?
     ORDER BY start_ts ASC`,
  ).all(dayLego.start_ts, dayLego.end_ts) as Array<{
    coord: string; start_ts: number; end_ts: number;
  }>;

  // 2. DP — compute the cluster tree.
  const atoms: AtomInput[] = atomRows.map((r) => ({
    coord: r.coord, startTs: r.start_ts, endTs: r.end_ts,
  }));
  const tree = computeDayTree(atoms);
  if (tree === null) {
    // Empty day — return ok with empty content; drainer persists state='done'.
    // DO NOT set abandoned:true (would delete the calendar-permanent day lego).
    return { ok: true, content: "", summary: "", elapsedMs: Date.now() - t0 };
  }

  // 3. Bottom-up recursive walk over the day's DIRECT CHILDREN.
  //    The day-root itself is NOT a cluster — it's the day lego. Walking
  //    `tree` directly (the root) would compute `clusterCoord = serializeCoord('session', tree.startTs)`
  //    and reparent every top-level child under that phantom cluster.
  //    Bug observed 2026-05-28: D-22 had 5 real top-level clusters but
  //    they all got parent_coord = S-(day's first atom time), leaving the
  //    day with 1 direct child and a 1-sentence day narration that
  //    collapsed multiple distinct arcs. Fix: iterate tree.children with
  //    parentCoord = dayLego.coord directly.
  const visited = new Set<string>();
  if (tree.kind === "internal") {
    for (const child of tree.children ?? []) {
      await walkCluster(db, child, dayLego.coord, identity, userContext, visited, onProgress, narrateLeaves, signal);
    }
  } else if (tree.kind === "leaf" && tree.atomCoord) {
    // Day has a single atom (rare — a tiny day). When narrateLeaves (catchup),
    // narrate it (idempotent — skip if already done) then re-parent it to
    // day.coord; on a hard failure markFailed and fall through (the day
    // narrates empty / from nothing). When narrateLeaves is FALSE (LIVE), do
    // NOT narrate here — the atom is already 'done' (the tree query gated on
    // state='done'); just re-parent it, matching the original LIVE behavior.
    const lego = getLegoByCoord(db, tree.atomCoord);
    let narratedHere = false;
    if (narrateLeaves && lego && lego.state !== "done") {
      const res = await narrateAtomRetrying(db, lego, identity, signal);
      if (!res.ok) {
        if (lego.state === "pending") transitionToDirty(db, lego.coord);
        markFailed(db, lego.coord);
      } else {
        narratedHere = true;
      }
    }
    const after = getLegoByCoord(db, tree.atomCoord);
    if (after && after.state === "done") {
      db.prepare(
        `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
         WHERE coord = ? AND (parent_coord IS NULL OR parent_coord != ?)`,
      ).run(dayLego.coord, tree.atomCoord, dayLego.coord);
      // Emit only on fresh narration (see the walkCluster leaf for rationale).
      if (narratedHere) {
        onProgress?.({
          kind: "item_done", coord: after.coord, grain: "atom",
          parent_coord: dayLego.coord, summary: after.summary ?? "",
          start_ts: after.start_ts, end_ts: after.end_ts,
        });
      }
    }
  }

  // 4. Cleanup pass — wide sweep within the day's time window.
  //    Catches deep orphans that prior reshapes left behind. Idempotent.
  cleanupStaleClusters(db, dayLego, visited);

  // 4b. Atom safety net — re-parent any atoms in this day's window whose
  //     parent_coord is NULL or points at a deleted cluster, attaching them
  //     directly to the day root. This catches edge cases like atoms with
  //     empty content/summary that get filtered out of cluster childRows
  //     queries and never reach the abandon-reparent path. Without this,
  //     they stay parent_coord=NULL after the walk, creating structural
  //     orphans even though the rest of the narration is correct.
  db.prepare(
    `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
     WHERE grain = 'atom'
       AND start_ts >= ? AND start_ts < ?
       AND (parent_coord IS NULL OR parent_coord NOT IN (SELECT coord FROM legos))`,
  ).run(dayLego.coord, dayLego.start_ts, dayLego.end_ts);

  // 5. Re-fetch day lego (cluster narrations may have updated atom parenting,
  //    but day's own stats are what we need for the fingerprint check).
  const freshDay = getLegoByCoord(db, dayLego.coord) ?? dayLego;

  // 6. Build day items from direct children (clusters + loose atoms parented
  //    to day, time-ordered). Gate on state='done' ONLY (Task 2.1 anti-drop):
  //    a done child with EMPTY content (a terse atom, a deterministic render
  //    that yields nothing, a born-vague turn) must STILL appear as a
  //    structural #N row — dropping it silently erases that thread from the
  //    day narration. The old `content != ''` filter caused exactly that.
  const directChildren = db.query(
    `SELECT coord, grain, start_ts, end_ts, content, summary, stats
     FROM legos
     WHERE parent_coord = ?
       AND state='done'
     ORDER BY start_ts ASC`,
  ).all(dayLego.coord) as Array<{
    coord: string; grain: string; start_ts: number; end_ts: number;
    content: string; summary: string | null; stats: string | null;
  }>;

  if (directChildren.length === 0) {
    return { ok: true, content: "", summary: "", elapsedMs: Date.now() - t0 };
  }

  // 7. Day fingerprint check — compare to last drain's stored value.
  const freshStats = freshDay.stats ? JSON.parse(freshDay.stats) : {};
  const storedDayFp = freshStats.child_fingerprint;
  // Notes homed at this day fold into the fingerprint: a new/changed note forces
  // re-narration; a stable note reuses the stored content (which already has it).
  const dayNotes = notesAt(db, dayLego.coord);
  const baseFp = computeDayFingerprint(directChildren);
  const noteSig = dayNotes.map((n) => `${n.id}:${n.text}`).join("|");
  const dayFp = noteSig ? `${baseFp}.n${createHash("sha1").update(noteSig).digest("hex").slice(0, 8)}` : baseFp;
  if (storedDayFp === dayFp && freshDay.content) {
    // Nothing materially changed since last narration — reuse.
    return {
      ok: true,
      content: freshDay.content,
      summary: freshDay.summary ?? "",
      elapsedMs: Date.now() - t0,
    };
  }

  // 8. Narrate the day from completed direct children.
  const dayItems = directChildren.map((c, i) =>
    `#${i + 1} ${fmtLocalHM(c.start_ts)}-${fmtLocalHM(c.end_ts)} — ${c.summary ?? ""}`
  ).join("\n");

  if (dayItems.trim().length < MIN_TIMELINE_CHARS) {
    return { ok: true, content: "", summary: "", elapsedMs: Date.now() - t0 };
  }

  signal?.set(dayLego.coord, "day");
  let response: Awaited<ReturnType<typeof productionNarrate>>;
  try {
    response = await productionNarrate({
      grain: "day",
      coord: dayLego.coord,
      timeline: dayItems,
      priorText: "",
      identity,
      userContext,
    });
  } finally {
    signal?.clear();
  }

  // Weave the journal-keeper's connecting notes in VERBATIM (their own words,
  // cited to the items they link). Added deterministically after narration so the
  // insight reads exactly as written and the LLM's cite/length budget is untouched.
  let content = response.content;
  let summary = response.summary;
  if (response.ok && dayNotes.length) {
    const noteSents = dayNotes.map((n) => {
      const cites = n.edges
        .map((e) => { const idx = directChildren.findIndex((c) => c.coord === e); return idx >= 0 ? `#${idx + 1}` : null; })
        .filter(Boolean)
        .join(", ");
      return `${cites ? cites + " " : ""}${n.text}`;
    });
    content = `${noteSents.join("\n")}\n${content}`;
    summary = `${summary}${summary.trim().endsWith(".") ? "" : "."} Noted: ${dayNotes.map((n) => n.text).join("; ")}.`;
  }

  // 9. Merge child_fingerprint into stats for next drain's reuse check.
  const mergedStats = { ...freshStats, child_fingerprint: dayFp };

  return {
    ok: response.ok,
    content,
    summary,
    elapsedMs: response.elapsedMs,
    raw: response.raw,
    stats: JSON.stringify(mergedStats),
  };
}

async function walkCluster(
  db: Database,
  node: DPTree,
  parentCoord: string,
  identity: UserIdentity | undefined,
  userContext: string | undefined,
  visited: Set<string>,
  onProgress?: (ev: GrainEvent) => void,
  narrateLeaves: boolean = false,
  signal?: NarratingSignal,
): Promise<void> {
  if (node.kind === "leaf") {
    // Singleton atom inlined at this parent. Catchup day-by-day (2026-06-03):
    // when narrateLeaves (catchup) and the atom is not already done, narrate it
    // here (co-located with its cluster, in global start_ts order), THEN set
    // parent_coord. When narrateLeaves is FALSE (LIVE), do NOT narrate in the
    // walk — the tree was built from state='done' atoms only, so a leaf here is
    // already done; just re-parent it (the ORIGINAL LIVE behavior: tree from
    // done atoms; re-parent done atoms only; never narrate in the walk). This
    // is what keeps a pending near-midnight atom from being closed early and a
    // later straggler from splitting into a separate next-day atom.
    if (node.atomCoord) {
      const lego = getLegoByCoord(db, node.atomCoord);
      // IDEMPOTENT: skip atoms already done (live narrated them; a re-run
      // already did). Only narrate dirty/pending (and only in catchup, gated by
      // narrateLeaves). narrateAtom → narrateAtomGrain self-persists state='done'
      // on ok, and already retries internally up to MAX_RETRIES=3 for
      // parse/schema/cite — that IS "a couple of inline retries" with zero new
      // retry code.
      let narratedHere = false;
      if (narrateLeaves && lego && lego.state !== "done") {
        const res = await narrateAtomRetrying(db, lego, identity, signal);
        if (!res.ok) {
          // SIMPLE FAILURE RULE: mark failed and MOVE ON. No cross-pass
          // resurrection. markFailed's precondition is state='dirty', so a
          // window-edge PENDING atom must be flipped to dirty first or the
          // markFailed no-ops and the atom loops forever.
          if (lego.state === "pending") transitionToDirty(db, lego.coord);
          markFailed(db, lego.coord);
          return; // no done atom — emit no item_done; next atom narrates w/o this prior.
        }
        narratedHere = true;
      }
      // Re-parent the (now-done) atom to this cluster — UNCHANGED from before.
      db.prepare(
        `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
         WHERE coord = ? AND (parent_coord IS NULL OR parent_coord != ?)`,
      ).run(parentCoord, node.atomCoord, parentCoord);
      // Emit item_done ONLY when this walk actually narrated the atom — never
      // for an already-done atom we merely re-parented (a re-run / live-then-day
      // pass). Otherwise the live feed would re-reveal every atom each catchup
      // pass, and an idempotent re-run would not be a silent no-op.
      if (narratedHere && onProgress) {
        const a = getLegoByCoord(db, node.atomCoord);
        if (a && a.state === "done") {
          onProgress({
            kind: "item_done", coord: a.coord, grain: "atom",
            parent_coord: parentCoord, summary: a.summary ?? "",
            start_ts: a.start_ts, end_ts: a.end_ts,
          });
        }
      }
    }
    return;
  }

  // Internal node — CONTENT-ADDRESS this cluster's coord: start-minute + the
  // sha1 of its atom set. Computed UP FRONT (before the recursion below re-parents
  // children to clusterCoord). `collectAtomCoords(node)` is a pure walk of the
  // in-memory DP node (no DB, no dependence on children being narrated), so it is
  // safe to compute here. Content-addressing makes this cluster's coord differ
  // from its first child's (whose start atom it shares) — without it they collide
  // on the same minute-coord and MERGE (see serializeClusterCoord in coord.ts).
  const fp = fingerprintAtomSet(collectAtomCoords(node));
  const clusterCoord = serializeClusterCoord(node.startTs, fp);

  // Recurse children FIRST (bottom-up).
  for (const child of node.children ?? []) {
    await walkCluster(db, child, clusterCoord, identity, userContext, visited, onProgress, narrateLeaves, signal);
  }

  // Children persisted — fetch THIS cluster's direct children. Gate on
  // state='done' ONLY (Task 2.1 anti-drop): a done child with an EMPTY summary
  // must STILL appear as a structural #N row, otherwise the cluster narration
  // silently loses that thread. The old `summary != ''` filter dropped it.
  // `summary` is therefore now nullable here — the body-builder uses `?? ""`.
  const childRows = db.query(
    `SELECT coord, summary, start_ts, end_ts FROM legos
     WHERE parent_coord = ? AND state='done'
     ORDER BY start_ts ASC`,
  ).all(clusterCoord) as Array<{
    coord: string; summary: string | null; start_ts: number; end_ts: number;
  }>;

  if (childRows.length === 0) {
    // No children — abandon. Re-parent any atoms that may have been pointing
    // here back to the grandparent (orphan-prevention).
    db.prepare(
      `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
       WHERE parent_coord = ?`,
    ).run(parentCoord, clusterCoord);
    return;
  }

  // `fp` (the atom-set fingerprint) is already computed above — it's embedded in
  // clusterCoord, so a lego found at this coord necessarily has the same atom set.
  visited.add(clusterCoord);

  // Check existing cluster lego.
  const existing = getLegoByCoord(db, clusterCoord);
  const storedFp = existing?.stats ? JSON.parse(existing.stats).atom_fingerprint : null;

  if (existing && storedFp === fp && existing.state === "done") {
    // Atom set unchanged — reuse content. Fix parent_coord if shifted.
    if (existing.parent_coord !== parentCoord) {
      db.prepare(
        `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
         WHERE coord = ?`,
      ).run(parentCoord, clusterCoord);
    }
    return;
  }

  // No fingerprint match — build items and narrate. `?? ""` because the gate
  // above (Task 2.1) no longer filters empty/NULL summaries, so a done child
  // may now carry an empty summary; it still gets its #N structural row.
  const items = childRows.map((c, i) =>
    `#${i + 1} ${fmtLocalHM(c.start_ts)}-${fmtLocalHM(c.end_ts)} — ${c.summary ?? ""}`
  ).join("\n");

  if (items.length < MIN_TIMELINE_CHARS) {
    // Insufficient content — abandon. Re-parent children to grandparent.
    db.prepare(
      `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
       WHERE parent_coord = ?`,
    ).run(parentCoord, clusterCoord);
    visited.delete(clusterCoord);
    return;
  }

  signal?.set(clusterCoord, "session");
  let response: Awaited<ReturnType<typeof productionNarrate>>;
  try {
    response = await productionNarrate({
      grain: "session",
      coord: clusterCoord,
      timeline: items,
      priorText: "",
      identity,
      userContext,
    });
  } finally {
    signal?.clear();
  }

  if (!response.ok) {
    // Narration failed (call error/timeout, or output unrecoverable even by
    // parseStrictJson's extractEnvelope salvage). Don't persist a broken cluster —
    // but DON'T strand its children either: re-parent them to the GRANDPARENT
    // (mirroring the two abandon paths above). Without this, the children keep
    // parent_coord = this never-persisted coord and narrateDayRecursive's orphan
    // safety-net (step 4b) sweeps them to the DAY ROOT — the ">11 direct children"
    // tree corruption (observed twice: ש"ח JSON break on D-2026-06-03, whitespace
    // output degeneration on D-2026-06-09). visited.delete so a stale lego at this
    // coord from a prior run is cleaned up rather than kept as a phantom.
    db.prepare(
      `UPDATE legos SET parent_coord = ?, updated_ts = strftime('%s','now')
       WHERE parent_coord = ?`,
    ).run(parentCoord, clusterCoord);
    visited.delete(clusterCoord);
    return;
  }

  // Upsert cluster lego as state='done'.
  upsertClusterLego(db, {
    coord: clusterCoord,
    start_ts: node.startTs,
    end_ts: node.endTs,
    parent_coord: parentCoord,
    content: response.content,
    summary: response.summary,
    atom_fingerprint: fp,
  });

  // Emit cluster_done ONLY on the real-narration path — never on the
  // fingerprint-reuse early-return or the abandon early-returns above.
  onProgress?.({
    kind: "cluster_done", coord: clusterCoord, parent_coord: parentCoord,
    summary: response.summary, start_ts: node.startTs, end_ts: node.endTs,
  });
}

function collectAtomCoords(node: DPTree): string[] {
  if (node.kind === "leaf") {
    return node.atomCoord ? [node.atomCoord] : [];
  }
  const out: string[] = [];
  for (const child of node.children ?? []) {
    out.push(...collectAtomCoords(child));
  }
  return out;
}

export function fingerprintAtomSet(atomCoords: string[]): string {
  const sorted = [...atomCoords].sort();
  return createHash("sha1").update(sorted.join("\n")).digest("hex").slice(0, 16);
}

function computeDayFingerprint(
  children: Array<{ coord: string; stats: string | null }>,
): string {
  const items = children.map((c) => {
    const childFp = c.stats ? (JSON.parse(c.stats).atom_fingerprint ?? "") : "";
    return `${c.coord}:${childFp}`;
  }).sort();
  return createHash("sha1").update(items.join("\n")).digest("hex").slice(0, 16);
}

function cleanupStaleClusters(
  db: Database,
  dayLego: LegoRow,
  visited: Set<string>,
): void {
  if (visited.size === 0) {
    db.prepare(
      `DELETE FROM legos WHERE grain='session'
       AND start_ts >= ? AND end_ts <= ?`,
    ).run(dayLego.start_ts, dayLego.end_ts);
    return;
  }
  const visitedList = Array.from(visited);
  const placeholders = visitedList.map(() => "?").join(",");
  db.prepare(
    `DELETE FROM legos WHERE grain='session'
     AND start_ts >= ? AND end_ts <= ?
     AND coord NOT IN (${placeholders})`,
  ).run(dayLego.start_ts, dayLego.end_ts, ...visitedList);
}

interface UpsertClusterArgs {
  coord: string;
  start_ts: number;
  end_ts: number;
  parent_coord: string;
  content: string;
  summary: string;
  atom_fingerprint: string;
}

function upsertClusterLego(db: Database, args: UpsertClusterArgs): void {
  const now = Math.floor(Date.now() / 1000);
  const stats = JSON.stringify({ atom_fingerprint: args.atom_fingerprint });
  db.prepare(
    `INSERT INTO legos
       (coord, grain, start_ts, end_ts, state, retry_count, stats,
        content, summary, parent_coord, updated_ts)
     VALUES (?, 'session', ?, ?, 'done', 0, ?, ?, ?, ?, ?)
     ON CONFLICT(coord) DO UPDATE SET
       start_ts = excluded.start_ts,
       end_ts = excluded.end_ts,
       state = excluded.state,
       stats = excluded.stats,
       content = excluded.content,
       summary = excluded.summary,
       parent_coord = excluded.parent_coord,
       updated_ts = excluded.updated_ts`,
  ).run(
    args.coord,
    args.start_ts,
    args.end_ts,
    stats,
    args.content,
    args.summary,
    args.parent_coord,
    now,
  );
}

// ---------------------------------------------------------------------------
// Stub narrator — for smoke tests; deterministic output, no LLM call.
// ---------------------------------------------------------------------------

function stubNarrate(lego: LegoRow): NarrateResponse {
  return {
    ok: true,
    content: `[STUB] narrated ${lego.coord} (${lego.grain}, window ${lego.start_ts}-${lego.end_ts})`,
    summary: `[STUB] ${lego.grain} ${lego.coord}`,
    elapsedMs: 1,
  };
}
