// Regression: cluster COORD COLLISION (2026-06-07).
//
// A DP node's first segment always starts at the node's own start atom, so a
// node and its first INTERNAL child share a start-minute. With minute-only
// session coords (`S-<localISOminute>`) they get the SAME coord and MERGE in
// the DB (children are looked up by `WHERE parent_coord=?`, and upsert-by-coord
// overwrites the child's row). Result: >11-child clusters, self-parents, loose
// atoms, duplicate narrations. Content-addressing the cluster coord
// (`S-<min>-<atomFingerprint>`) makes a parent ≠ its child by construction.
//
// The invariant this guards: every DISTINCT internal node in the DP tree must
// persist as its OWN cluster row. Pre-fix the colliding pair merges to one row
// (dbSessions < pure internal-node count). Post-fix they coexist (equal).
//
// Subprocess + mock.module(ollama-json) — same harness as day-walk-narrate.test.ts
// (mock.module is process-global; isolate per scenario). Stub → $0, deterministic.

import { describe, it, expect } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";
const DAY_COORD = "D-2026-05-22";
const DAY_START = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
const DAY_END = DAY_START + 86400;
const WEEK_COORD = "W-2026-05-17";
const WEEK_START = Math.floor(Date.UTC(2026, 4, 17, 0, 0, 0) / 1000);

function runSubprocess(body: string): any {
  const prelude = `
    import { mock } from "bun:test";
    const stubCall = async (_s, _u) => ({ ok: true, result: { raw: JSON.stringify({ summary: "stub headline", cite: "#1" }), ms: 1, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 } });
    mock.module("${REPO_ROOT}/src/narrate/ollama-json", () => ({ callOllamaForAtom: stubCall, callOllamaForGrain: stubCall }));

    import { Database } from "bun:sqlite";
    import { applyV6Schema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest } from "${REPO_ROOT}/src/clock";
    import { serializeCoord } from "${REPO_ROOT}/src/orchestrator/coord";
    import { computeDayTree } from "${REPO_ROOT}/src/orchestrator/tree-clustering";
    import { createNarratorWrapper } from "${REPO_ROOT}/src/orchestrator/narrator-wrapper";
    import { getLegoByCoord } from "${REPO_ROOT}/src/orchestrator/lego";

    _resetTZForTest();
    const db = new Database(":memory:");
    applyV6Schema(db);
    const DAY_COORD = ${JSON.stringify(DAY_COORD)};
    const DAY_START = ${DAY_START};
    const DAY_END = ${DAY_END};
    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'day', ?, ?, 'dirty', 0, strftime('%s','now'))").run(DAY_COORD, DAY_START, DAY_END);
    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'week', ?, ?, 'pending', 0, strftime('%s','now'))").run(${JSON.stringify(WEEK_COORD)}, ${WEEK_START}, ${WEEK_START} + 7 * 86400);

    let nextEventId = 1;
    function seedAtom(ts) {
      const eid = nextEventId++;
      const coord = serializeCoord("atom", ts);
      db.prepare("INSERT INTO raw_events (id, ts, source, type, payload, active) VALUES (?, ?, 'claude', 'agent_said', ?, 1)").run(eid, ts, JSON.stringify({ sessionId: "s1", text: "did thing " + eid }));
      db.prepare("INSERT INTO event_subjects (event_id, subject_id, subject_kind, subject_role) VALUES (?, 'ethan', 'person', 'actor')").run(eid);
      db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, scope_key, parent_coord, stats, updated_ts) VALUES (?, 'atom', ?, ?, 'pending', 0, 'claude|s1', ?, ?, strftime('%s','now'))").run(coord, ts, ts, DAY_COORD, JSON.stringify({ event_ids: [eid] }));
    }
    const narrate = createNarratorWrapper({ narrateLeaves: true });
    async function runDay() { return await narrate({ lego: getLegoByCoord(db, DAY_COORD), db }); }
  `;
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") childEnv[k] = v;
  childEnv.ENGRAM_TZ = "UTC";
  const proc = Bun.spawnSync({ cmd: ["bun", "-e", prelude + body], env: childEnv, stdout: "pipe", stderr: "pipe" });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) throw new Error(`subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("cluster coord collision — every distinct DP node persists as its own row", () => {
  it("42-atom day with a forced node↔first-internal-child collision: dbSessions === pure internal-node count, no self-parent, no >11-child cluster", () => {
    const result = runSubprocess(`
      // v9 layout (the old 3-atom-burst layout relied on v8 producing sub-5
      // clusters, which the subset-DP correctly refuses — and v9 also dodges
      // soft collisions by inlining a parent's first atoms as singletons).
      // Force the collision instead: group A = 8 tight atoms @1s + 4 bursts of
      // 6 @15s (5min apart). Inlining the 8-burst needs 8 + 4 = 12 > 11 slots,
      // so the depth-1 group-A cluster MUST wrap its first segment as a
      // sub-cluster starting at the same second → same-minute coord collision.
      // 10 lone filler atoms (hours apart) fill the root and isolate group A.
      // Verified deterministic under v9: internal=4, collisions=1.
      const M = 60;
      for (let i = 0; i < 8; i++) seedAtom(DAY_START + i);
      for (let b = 0; b < 4; b++) for (let i = 0; i < 6; i++) seedAtom(DAY_START + 5 * M + b * 5 * M + i * 15);
      for (let f = 0; f < 10; f++) seedAtom(DAY_START + 4 * 3600 + f * 3600);

      // Pure DP tree from the SAME atoms the walk will read → expected structure.
      const atomRows = db.query("SELECT coord, start_ts, end_ts FROM legos WHERE grain='atom' AND start_ts >= ? AND start_ts < ? ORDER BY start_ts ASC").all(DAY_START, DAY_END);
      const atoms = atomRows.map((r) => ({ coord: r.coord, startTs: r.start_ts, endTs: r.end_ts }));
      const tree = computeDayTree(atoms);
      let expectedInternal = 0, collisions = 0;
      const visit = (n, isRoot) => {
        if (n.kind !== "internal") return;
        if (!isRoot) expectedInternal++;
        const nc = serializeCoord("session", n.startTs);
        for (const c of (n.children || [])) {
          if (!isRoot && c.kind === "internal" && serializeCoord("session", c.startTs) === nc) collisions++;
          visit(c, false);
        }
      };
      visit(tree, true);

      await runDay();

      const sessions = db.query("SELECT coord, parent_coord FROM legos WHERE grain='session'").all();
      const dbSessions = sessions.length;
      const selfParents = sessions.filter((s) => s.parent_coord === s.coord).length;
      // max direct-children of any session
      let maxChildren = 0;
      for (const s of sessions) {
        const n = db.query("SELECT COUNT(*) c FROM legos WHERE parent_coord = ?").get(s.coord).c;
        if (n > maxChildren) maxChildren = n;
      }
      console.log(JSON.stringify({ expectedInternal, collisions, dbSessions, selfParents, maxChildren }));
    `);

    // The layout must actually exercise the bug (guards against the DP changing).
    expect(result.collisions).toBeGreaterThan(0);
    // THE FIX: each distinct DP internal node persists as its own row (no merge).
    expect(result.dbSessions).toBe(result.expectedInternal);
    // No cluster is its own parent.
    expect(result.selfParents).toBe(0);
    // No cluster exceeds the DP's hard child cap.
    expect(result.maxChildren).toBeLessThanOrEqual(11);
  }, 60_000);
});
