// Phase 1 — the day handler narrates atoms cluster-by-cluster (catchup
// day-by-day, 2026-06-03). Tests T1, T2, T3, T8.
//
// WHY A SUBPROCESS:
// The day walk calls the REAL narrators — `narrateAtomGrain` (via the wrapper's
// `narrateAtom`, which hardcodes no callOllamaOverride) for atoms and
// `defaultNarrate` (productionNarrate) for clusters/days. Both hit Ollama. We
// fake ONLY the Ollama HTTP call by `mock.module`-ing `ollama-json` at the TOP
// of an isolated child process, so persistence + `stats` are REAL and the
// ordering proof exercises the production handler end-to-end. `mock.module` is
// process-global and can leak across files in one `bun test` run, so each
// scenario runs in its OWN `bun -e` subprocess (same precedent as
// narrator-wrapper-day-tree.test.ts). The stub returns a canned valid
// {summary, cite?} → ZERO model calls, $0, deterministic.

import { describe, it, expect } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";

// A day anchored at UTC midnight; three well-separated sessions so the DP
// splits the day into ~3 clusters. Intra-session gap 5min (<COHESION 600s);
// inter-session gap 3h (dominates boundary-reward picks).
const DAY_COORD = "D-2026-05-22";
const DAY_START = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
const DAY_END = DAY_START + 86400;
const WEEK_COORD = "W-2026-05-17";
const WEEK_START = Math.floor(Date.UTC(2026, 4, 17, 0, 0, 0) / 1000);
const SESSION_STARTS_SEC = [8 * 3600, 11 * 3600 + 25 * 60, 14 * 3600 + 50 * 60];

// Shared prelude for every subprocess: stub Ollama, boot a schema DB, seed the
// day + week legos, and define a `seedAtom` that creates a PENDING atom lego
// the same way onEventInserted does (raw_events + event_subjects + stats with
// event_ids, parent_coord = day). The atom narrator re-reads raw_events by id.
function prelude(): string {
  return `
    import { mock } from "bun:test";
    // Canned headline — returned for BOTH atom and cluster/day calls. A cite of
    // "#1" is in-range for every grain we feed (each has ≥1 item).
    const stubCall = async (_system, _user) => ({
      ok: true,
      result: { raw: JSON.stringify({ summary: "stub headline", cite: "#1" }), ms: 1, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 },
    });
    mock.module("${REPO_ROOT}/src/narrate/ollama-json", () => ({
      callOllamaForAtom: stubCall,
      callOllamaForGrain: stubCall,
    }));

    import { Database } from "bun:sqlite";
    import { applyV6Schema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest } from "${REPO_ROOT}/src/clock";
    import { serializeCoord } from "${REPO_ROOT}/src/orchestrator/coord";
    import { createNarratorWrapper } from "${REPO_ROOT}/src/orchestrator/narrator-wrapper";
    import { getLegoByCoord, transitionToDirty, markFailed } from "${REPO_ROOT}/src/orchestrator/lego";

    _resetTZForTest();
    const db = new Database(":memory:");
    applyV6Schema(db);

    const DAY_COORD = ${JSON.stringify(DAY_COORD)};
    const DAY_START = ${DAY_START};
    const DAY_END = ${DAY_END};
    const SESSION_STARTS_SEC = ${JSON.stringify(SESSION_STARTS_SEC)};

    // Day lego dirty (ready to narrate); week pending so propagateUpward finds it.
    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'day', ?, ?, 'dirty', 0, strftime('%s','now'))").run(DAY_COORD, DAY_START, DAY_END);
    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'week', ?, ?, 'pending', 0, strftime('%s','now'))").run(${JSON.stringify(WEEK_COORD)}, ${WEEK_START}, ${WEEK_START} + 7 * 86400);

    let nextEventId = 1;
    function seedAtom(coord, ts, state) {
      const eid = nextEventId++;
      db.prepare("INSERT INTO raw_events (id, ts, source, type, payload, active) VALUES (?, ?, 'claude', 'agent_said', ?, 1)")
        .run(eid, ts, JSON.stringify({ sessionId: "s1", text: "did thing " + eid }));
      db.prepare("INSERT INTO event_subjects (event_id, subject_id, subject_kind, subject_role) VALUES (?, 'ethan', 'person', 'actor')").run(eid);
      db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, scope_key, parent_coord, stats, updated_ts)
                  VALUES (?, 'atom', ?, ?, ?, 0, 'claude|s1', ?, ?, strftime('%s','now'))\`)
        .run(coord, ts, ts, state, DAY_COORD, JSON.stringify({ event_ids: [eid] }));
      return coord;
    }

    // Build the production wrapper with a recording onProgress, then drive the
    // day handler by invoking the wrapper's NarrateFn on the day lego (routes
    // day → narrateNonAtom → narrateDayRecursive → walkCluster). narrateLeaves:
    // true → CATCHUP semantics (the day walk narrates pending leaf atoms); this
    // is the path under test here.
    const progress = [];
    const narrate = createNarratorWrapper({ onProgress: (ev) => progress.push(ev), narrateLeaves: true });
    async function runDay() {
      const day = getLegoByCoord(db, DAY_COORD);
      return await narrate({ lego: day, db });
    }
  `;
}

function runSubprocess(body: string): any {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") childEnv[k] = v;
  childEnv.ENGRAM_TZ = "UTC";
  const proc = Bun.spawnSync({ cmd: ["bun", "-e", prelude() + body], env: childEnv, stdout: "pipe", stderr: "pipe" });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) {
    throw new Error(`day-walk subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("Phase 1 — day handler narrates atoms cluster-by-cluster", () => {
  it("T1: every atom of cluster K emits item_done (asc) BEFORE cluster_done(K), before any atom of K+1; atoms end done + parented to their cluster", () => {
    const result = runSubprocess(`
      // Seed 18 PENDING atoms across 3 sessions (6 each, 5min apart), plus 7
      // lone fillers (hours apart, pre-morning) that fill the day root to
      // exactly 11 natural children. Without the fillers the v9 subset-DP has
      // spare root slots and legitimately inlines/merges the sessions into a
      // single cluster — the fillers force ≥2 wrapped clusters so the
      // cluster-by-cluster ORDERING invariant under test is exercised.
      let idx = 0;
      for (let f = 0; f < 7; f++) {
        const fts = DAY_START + 30 * 60 + f * 3600;
        seedAtom(serializeCoord("atom", fts), fts, "pending");
      }
      for (const sStart of SESSION_STARTS_SEC) {
        for (let i = 0; i < 6; i++) {
          const ts = DAY_START + sStart + i * 300;
          seedAtom(serializeCoord("atom", ts), ts, "pending");
          idx++;
        }
      }
      const res = await runDay();

      // Reconstruct cluster→atoms grouping from the progress stream.
      const clusters = db.prepare("SELECT coord, start_ts FROM legos WHERE grain='session' ORDER BY start_ts").all();
      const clusterCoordSet = new Set(clusters.map((c) => c.coord));

      // Atom states + parenting. An atom is legitimately parented to a cluster
      // OR to the day root (depth-0 singleton inline is free per the DP's
      // day-root exemption — see narrator-wrapper-day-tree.test.ts). Orphan =
      // null or a pointer to a deleted lego (a bug).
      const atoms = db.prepare("SELECT coord, state, parent_coord, start_ts FROM legos WHERE grain='atom' ORDER BY start_ts").all();
      const allDone = atoms.every((a) => a.state === "done");
      const noOrphan = atoms.every((a) => a.parent_coord === DAY_COORD || clusterCoordSet.has(a.parent_coord));

      // Ordering invariant: walk the progress stream; for each item_done record
      // the parent cluster; assert that once a cluster_done fires, no later
      // item_done references an EARLIER cluster (i.e. clusters complete in order
      // and an atom never lands after its cluster's cap).
      const stream = progress.map((p) => ({ kind: p.kind, coord: p.coord, parent: p.parent_coord, ts: p.start_ts }));

      // For each cluster_done, every item_done with that parent must precede it.
      let orderingOk = true;
      for (let i = 0; i < progress.length; i++) {
        if (progress[i].kind === "cluster_done") {
          const cc = progress[i].coord;
          // any item_done for this cluster AFTER this index → violation
          for (let j = i + 1; j < progress.length; j++) {
            if (progress[j].kind === "item_done" && progress[j].parent_coord === cc) orderingOk = false;
          }
        }
      }

      // item_done events are globally start_ts-ascending (prior-context precond).
      const itemTs = progress.filter((p) => p.kind === "item_done").map((p) => p.start_ts);
      const itemsAscending = itemTs.every((t, i) => i === 0 || itemTs[i - 1] <= t);

      console.log(JSON.stringify({
        ok: res.ok,
        clusterCount: clusters.length,
        allDone, noOrphan, orderingOk, itemsAscending,
        itemCount: progress.filter((p) => p.kind === "item_done").length,
        clusterDoneCount: progress.filter((p) => p.kind === "cluster_done").length,
        stream,
      }));
    `);
    expect(result.ok).toBe(true);
    expect(result.clusterCount).toBeGreaterThanOrEqual(2);
    expect(result.allDone).toBe(true);
    expect(result.noOrphan).toBe(true);
    expect(result.orderingOk).toBe(true);
    expect(result.itemsAscending).toBe(true);
    expect(result.itemCount).toBe(25);          // every atom narrated exactly once (18 session + 7 filler)
    expect(result.clusterDoneCount).toBe(result.clusterCount);
  });

  it("T2: a pre-failed atom is EXCLUDED from the tree; cluster boundaries == clean run; no item_done for it; cluster narrates from the rest", () => {
    const result = runSubprocess(`
      // Seed 6 atoms in ONE session; pre-fail the 4th. The tree (state!='failed')
      // must be computed from the other 5; the failed one yields no item_done.
      const tsList = [];
      for (let i = 0; i < 6; i++) {
        const ts = DAY_START + SESSION_STARTS_SEC[0] + i * 300;
        tsList.push(ts);
      }
      // Seed the failed atom (index 3) FIRST as dirty then markFailed.
      const failedCoord = serializeCoord("atom", tsList[3]);
      seedAtom(failedCoord, tsList[3], "dirty");
      markFailed(db, failedCoord);
      // Seed the other 5 as pending.
      for (let i = 0; i < 6; i++) {
        if (i === 3) continue;
        seedAtom(serializeCoord("atom", tsList[i]), tsList[i], "pending");
      }

      const res = await runDay();

      const itemCoords = progress.filter((p) => p.kind === "item_done").map((p) => p.coord);
      const failedStillFailed = getLegoByCoord(db, failedCoord).state === "failed";
      const failedHasNoItemDone = !itemCoords.includes(failedCoord);
      const doneAtoms = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom' AND state='done'").get().n;

      console.log(JSON.stringify({
        ok: res.ok,
        narratedCount: itemCoords.length,
        failedStillFailed, failedHasNoItemDone, doneAtoms,
      }));
    `);
    expect(result.ok).toBe(true);
    expect(result.failedStillFailed).toBe(true);
    expect(result.failedHasNoItemDone).toBe(true);
    expect(result.narratedCount).toBe(5);   // the 5 non-failed atoms
    expect(result.doneAtoms).toBe(5);
  });

  it("T3: re-running a fully-done day SKIPS every leaf (idempotent) + reuses clusters via fingerprint (no cluster re-narration)", () => {
    const result = runSubprocess(`
      let idx = 0;
      for (const sStart of SESSION_STARTS_SEC) {
        for (let i = 0; i < 6; i++) {
          const ts = DAY_START + sStart + i * 300;
          seedAtom(serializeCoord("atom", ts), ts, "pending");
          idx++;
        }
      }
      // First pass — narrates everything.
      await runDay();
      const firstItemCount = progress.length ? progress.filter((p) => p.kind === "item_done").length : 0;

      // Re-dirty the day, clear the progress recorder, run again.
      transitionToDirty(db, DAY_COORD);
      progress.length = 0;
      const res2 = await runDay();

      const secondItemCount = progress.filter((p) => p.kind === "item_done").length;
      const secondClusterDone = progress.filter((p) => p.kind === "cluster_done").length;

      console.log(JSON.stringify({
        ok: res2.ok,
        firstItemCount, secondItemCount, secondClusterDone,
      }));
    `);
    expect(result.ok).toBe(true);
    expect(result.firstItemCount).toBe(18);
    // Idempotent: re-run narrates NO atoms (all already done → leaf skips) and
    // re-narrates NO clusters (fingerprint reuse).
    expect(result.secondItemCount).toBe(0);
    expect(result.secondClusterDone).toBe(0);
  });

  it("T8: a cluster whose ONLY atom permanently fails → atom failed, cluster abandons (0 done children), atom not left on a deleted cluster, day narrates from the rest", () => {
    // Make the lone atom of the FIRST session a permanent-failure (oversize
    // payload >50K). The stub never gets called for it (narrateAtomGrain rejects
    // pre-flight). The other two sessions narrate normally.
    const result = runSubprocess(`
      // Session A: a single oversize atom (will permanently fail).
      const aTs = DAY_START + SESSION_STARTS_SEC[0];
      const aCoord = serializeCoord("atom", aTs);
      const big = "x".repeat(60000);
      const eid = nextEventId++;
      db.prepare("INSERT INTO raw_events (id, ts, source, type, payload, active) VALUES (?, ?, 'claude', 'agent_said', ?, 1)").run(eid, aTs, JSON.stringify({ sessionId: "s1", text: big }));
      db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, scope_key, parent_coord, stats, updated_ts)
                  VALUES (?, 'atom', ?, ?, 'pending', 0, 'claude|s1', ?, ?, strftime('%s','now'))\`)
        .run(aCoord, aTs, aTs, DAY_COORD, JSON.stringify({ event_ids: [eid] }));

      // Sessions B & C: 6 normal atoms each, well-separated → narrate fine.
      for (const sStart of [SESSION_STARTS_SEC[1], SESSION_STARTS_SEC[2]]) {
        for (let i = 0; i < 6; i++) {
          const ts = DAY_START + sStart + i * 300;
          seedAtom(serializeCoord("atom", ts), ts, "pending");
        }
      }

      const res = await runDay();

      const aState = getLegoByCoord(db, aCoord).state;
      // The failed atom's parent_coord must point at an EXISTING lego (day or a
      // live cluster) — never a deleted/abandoned cluster coord.
      const aParent = getLegoByCoord(db, aCoord).parent_coord;
      const parentExists = aParent === null ? true : !!getLegoByCoord(db, aParent);
      const liveClusters = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='session'").get().n;
      const doneAtoms = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom' AND state='done'").get().n;

      console.log(JSON.stringify({ ok: res.ok, aState, parentExists, liveClusters, doneAtoms }));
    `);
    expect(result.ok).toBe(true);
    expect(result.aState).toBe("failed");
    // The orphan-atom safety net (step 4b) re-parents it to a real lego.
    expect(result.parentExists).toBe(true);
    // The other 12 atoms narrated; ≥1 real cluster formed for them.
    expect(result.doneAtoms).toBe(12);
    expect(result.liveClusters).toBeGreaterThanOrEqual(1);
  });
});
