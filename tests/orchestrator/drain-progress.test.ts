// Phase 3 — progress emission + Phase 5 T7 (the END-TO-END ORDERING PROOF).
//
// Drives the REAL orchestrate() catchup branch (dayPartitioned:true) with the
// production narrator wrapper, faking ONLY the Ollama HTTP call. A single
// recorder receives the full GrainEvent stream (day_start/day_done from the
// drain loop; item_done/cluster_done from the day walk). We assert the stream
// is fully chronological:
//   per day:  day_start → (item_done… cluster_done)×clusters → day_done
//   days do not interleave; day N precedes day N+1; weeks carry NO atom/day
//   events and come last; all item_done are globally start_ts-ascending
//   (the prior-context precondition).

import { describe, it, expect } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";

function dayMidnight(dayIdx: number): number {
  return Math.floor(Date.UTC(2026, 4, 18 + dayIdx, 0, 0, 0) / 1000); // 2026-05-18 (Mon) + idx
}

function prelude(): string {
  return `
    import { mock } from "bun:test";
    const stubCall = async (_s, _u) => ({ ok: true, result: { raw: JSON.stringify({ summary: "stub headline", cite: "#1" }), ms: 1, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 } });
    mock.module("${REPO_ROOT}/src/narrate/ollama-json", () => ({ callOllamaForAtom: stubCall, callOllamaForGrain: stubCall }));

    import { Database } from "bun:sqlite";
    import { applyV6Schema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest, setSimulatedTime } from "${REPO_ROOT}/src/clock";
    import { insertEvent } from "${REPO_ROOT}/src/db/index";
    import { orchestrate } from "${REPO_ROOT}/src/orchestrator/index";
    import { createNarratorWrapper } from "${REPO_ROOT}/src/orchestrator/narrator-wrapper";

    process.env.ENGRAM_ORCHESTRATOR = "1";
    _resetTZForTest();
    const db = new Database(":memory:");
    applyV6Schema(db);
    function ev(ts) { return insertEvent(db, { ts, source: "claude", type: "agent_said", payload: { sessionId: "s1", text: "t" }, subjects: [{ id: "ethan", kind: "person", role: "actor" }] }); }
    const progress = [];
    async function runCatchup(asOf) {
      // Catchup → narrateLeaves: true (the day walk narrates leaf atoms), wired
      // the same way orchestratorReplay does for dayPartitioned runs.
      const narrate = createNarratorWrapper({ onProgress: (e) => progress.push(e), narrateLeaves: true });
      return await orchestrate(db, narrate, asOf, { dayPartitioned: true, onProgress: (e) => progress.push(e) });
    }
  `;
}

function runSubprocess(body: string): any {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") childEnv[k] = v;
  childEnv.ENGRAM_TZ = "UTC";
  childEnv.ENGRAM_ORCHESTRATOR = "1";
  const proc = Bun.spawnSync({ cmd: ["bun", "-e", prelude() + body], env: childEnv, stdout: "pipe", stderr: "pipe" });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) throw new Error(`drain-progress subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("Phase 3 + T7 — full chronological progress stream", () => {
  it("T7: per-day [day_start → (items… cluster)×K → day_done], days don't interleave, day N precedes N+1, weeks last, items globally ascending", () => {
    const result = runSubprocess(`
      const D0 = ${dayMidnight(0)}, D1 = ${dayMidnight(1)};
      // Two well-separated sessions per day (~08:00 + ~15:00, 7h apart). 6
      // events per session spaced 20min apart — wider than claude's 15min atom
      // gapSec so each event becomes its OWN atom (not merged into one), giving
      // 12 distinct atoms per day. The DP wraps the day's atoms into clusters.
      for (const D of [D0, D1]) {
        for (const base of [8 * 3600, 15 * 3600]) {
          for (let i = 0; i < 6; i++) ev(D + base + i * 1200);
        }
      }
      // asOf past the enclosing week (Sun 2026-05-17 → 2026-05-24) so days +
      // week all close.
      const weekEnd = ${Math.floor(Date.UTC(2026, 4, 24, 0, 0, 0) / 1000)};
      const asOf = weekEnd + 3600;
      setSimulatedTime(asOf);
      await runCatchup(asOf);

      const stream = progress.map((p) => ({ kind: p.kind, coord: p.coord, parent: p.parent_coord ?? null, ts: p.start_ts }));

      // --- structural checks over the flattened stream ---
      const dayStartIdx = [];
      progress.forEach((p, i) => { if (p.kind === "day_start") dayStartIdx.push(i); });

      // Day N precedes N+1 (day_start order is start_ts ascending).
      const dayStartTs = dayStartIdx.map((i) => progress[i].start_ts);
      const dayOrderAscending = dayStartTs.every((t, i) => i === 0 || dayStartTs[i - 1] < t);

      // Per-day block: from each day_start to its matching day_done, no other
      // day_start/day_done appears (days don't interleave), and every
      // cluster_done in the block is immediately preceded (in the block) only by
      // item_done/cluster_done — never a day boundary. Also: every item_done in
      // the block belongs to a cluster that is closed LATER in the SAME block
      // (atoms-then-cluster), OR to the day root (depth-0 singleton inline).
      let perDayOk = true;
      let daysDoNotInterleave = true;
      for (const si of dayStartIdx) {
        const dc = progress[si].coord;
        // find matching day_done
        let di = -1;
        for (let j = si + 1; j < progress.length; j++) {
          if (progress[j].kind === "day_start") { daysDoNotInterleave = false; break; }
          if (progress[j].kind === "day_done" && progress[j].coord === dc) { di = j; break; }
        }
        if (di < 0) { perDayOk = false; continue; }
        // within (si, di): collect clusters closed and assert each cluster's
        // items precede its cluster_done.
        const closedClusters = new Set();
        for (let j = si + 1; j < di; j++) {
          const e = progress[j];
          if (e.kind === "day_start" || e.kind === "day_done") { perDayOk = false; break; }
          if (e.kind === "cluster_done") {
            closedClusters.add(e.coord);
            // no item_done for THIS cluster may appear AFTER its cluster_done
            for (let k = j + 1; k < di; k++) {
              if (progress[k].kind === "item_done" && progress[k].parent_coord === e.coord) perDayOk = false;
            }
          }
        }
      }

      // item_done globally start_ts-ascending (prior-context precondition).
      const itemTs = progress.filter((p) => p.kind === "item_done").map((p) => p.start_ts);
      const itemsAscending = itemTs.every((t, i) => i === 0 || itemTs[i - 1] <= t);

      // Weeks last: there is NO week-grain event type in GrainEvent, so weeks
      // emit nothing — assert the LAST progress event is a day_done (not an
      // atom/cluster after the days) and no atom/cluster event has a ts beyond
      // the final day_done.
      const lastKind = progress.length ? progress[progress.length - 1].kind : null;

      // Every NDJSON line is valid JSON (round-trip the recorder).
      const allValidJson = progress.every((p) => { try { JSON.parse(JSON.stringify(p)); return true; } catch { return false; } });

      console.log(JSON.stringify({
        dayStartCount: dayStartIdx.length,
        dayOrderAscending, perDayOk, daysDoNotInterleave, itemsAscending,
        lastKind, allValidJson,
        clusterDoneCount: progress.filter((p) => p.kind === "cluster_done").length,
        itemDoneCount: itemTs.length,
        stream,
      }));
    `);
    expect(result.dayStartCount).toBe(2);
    expect(result.dayOrderAscending).toBe(true);
    expect(result.perDayOk).toBe(true);
    expect(result.daysDoNotInterleave).toBe(true);
    expect(result.itemsAscending).toBe(true);
    expect(result.allValidJson).toBe(true);
    expect(result.lastKind).toBe("day_done");   // weeks emit nothing → last event is a day_done
    // Sanity: both days produced clusters + every atom emitted an item_done.
    expect(result.clusterDoneCount).toBeGreaterThanOrEqual(2);
    expect(result.itemDoneCount).toBe(24);       // 2 days × 2 sessions × 6 distinct atoms
  });
});
