// LIVE-regression (T6 variant) — a pending gap-atom near local midnight must
// NOT be narrated+closed early by the day walk (2026-06-03 fix).
//
// THE REGRESSION THIS GUARDS. Phase 1 widened the day-tree atom query from
// state='done' to state!='failed' AND made the walk's leaf narrate the atom.
// In CATCHUP that's correct (the day runs before its atoms narrate). In LIVE
// it's a behavior change: when a gap-atom's last event lands within gap_sec
// (~900s) of local midnight and the day closes while that atom is STILL
// pending, the widened walk narrates+closes that atom early. A later straggler
// event — still inside the original atom's gap window — then SPLITS into a
// separate next-day atom instead of EXTENDING the first. LIVE must stay
// behaviorally unchanged: the day tree is built from state='done' atoms only,
// the walk re-parents done atoms and NEVER narrates in the walk, the pending
// atom is left for the atom-grain drain phase, and the straggler extends it.
//
// THE FIX: createNarratorWrapper({ narrateLeaves }) — false for LIVE (default),
// true only for catchup. This test runs the REAL orchestrate() LIVE branch
// (dayPartitioned:false) with narrateLeaves:false, faking ONLY the Ollama HTTP
// call (mock.module on ollama-json, isolated subprocess; same precedent as
// catchup-day-order.test.ts). Events seeded the production way via insertEvent.
// :memory:, stubbed, $0.
//
// SANITY (manual): flipping narrateLeaves to true below makes BOTH asserts
// fail — the day walk narrates the pending atom (narrated.atom >= 1, atom goes
// 'done') and the straggler then splits into a 2nd atom. That is the proof the
// flag actually gates the regression.

import { describe, it, expect } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";

// Day D0 anchored at UTC midnight; the next midnight is the day's close.
const D0 = Math.floor(Date.UTC(2026, 4, 20, 0, 0, 0) / 1000);
const NEXT_MIDNIGHT = D0 + 86400;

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

    // One claude session 's1'. agent_said (NOT user_said — user_said is a
    // freshStartType that always splits the atom; agent_said extends it).
    function ev(ts) {
      return insertEvent(db, { ts, source: "claude", type: "agent_said", payload: { sessionId: "s1", text: "t" }, subjects: [{ id: "ethan", kind: "person", role: "actor" }] });
    }

    const progress = [];
    function recorder(e) { progress.push(e); }
    // LIVE branch: dayPartitioned:false → narrateLeaves:false (the production
    // default; exactly how orchestratorReplay wires LIVE).
    async function runLive(asOf) {
      const narrate = createNarratorWrapper({ onProgress: recorder, narrateLeaves: false });
      return await orchestrate(db, narrate, asOf, { dayPartitioned: false, onProgress: recorder });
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
  if (proc.exitCode !== 0) throw new Error(`live-near-midnight-atom subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("LIVE regression — pending near-midnight atom not closed early by the day walk", () => {
  it("T6b: day closes while a gap-atom is still pending → LIVE walk does NOT narrate it; a straggler in its gap window EXTENDS rather than splits", () => {
    const result = runSubprocess(`
      const NEXT_MIDNIGHT = ${NEXT_MIDNIGHT};

      // A single agent_said at 23:55 — 300s BEFORE the next midnight, well
      // inside claude's 900s atom gap_sec. Creates a pending atom with
      // end_ts = NEXT_MIDNIGHT - 300, gap_sec = 900.
      ev(NEXT_MIDNIGHT - 300);

      // asOf 100s PAST the day boundary. Day end_ts (= NEXT_MIDNIGHT) <= asOf
      // → the DAY closes (pending → dirty). Atom end_ts + gap_sec
      // = (NEXT_MIDNIGHT - 300) + 900 = NEXT_MIDNIGHT + 600 > asOf
      // = NEXT_MIDNIGHT + 100 → the ATOM stays pending. So the day walk runs
      // with a still-pending atom in its window — the exact regression setup.
      const asOf1 = NEXT_MIDNIGHT + 100;
      setSimulatedTime(asOf1);
      const r1 = await runLive(asOf1);

      // After the LIVE pass:
      const atomRow = db.prepare("SELECT state, start_ts, end_ts, stats FROM legos WHERE grain='atom'").get();
      const atomCountAfterPass = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom'").get().n;
      const atomStateAfterPass = atomRow ? atomRow.state : "missing";
      const atomEventCountAfterPass = atomRow ? (JSON.parse(atomRow.stats).event_ids || []).length : 0;
      // The day must NOT have narrated the atom in the walk.
      const liveNarratedAtoms = r1.narrated.atom;
      const itemDoneEmitted = progress.filter((p) => p.kind === "item_done").length;
      const dayState = db.prepare("SELECT state FROM legos WHERE grain='day'").get().state;

      // Now the STRAGGLER: another agent_said at midnight+50s, in the SAME
      // session, still inside the ORIGINAL atom's gap window
      // (orig end_ts + gap_sec = NEXT_MIDNIGHT + 600 >= NEXT_MIDNIGHT + 50).
      // If the atom is still PENDING (correct LIVE behavior), insertEvent's
      // extend query finds it and APPENDS → still ONE atom. If the walk had
      // closed it to 'done' (the regression), the extend query (which filters
      // state='pending') finds nothing → a SECOND atom is created (split).
      ev(NEXT_MIDNIGHT + 50);

      const atomCountAfterStraggler = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom'").get().n;
      const atomEventCountAfterStraggler = (() => {
        const rows = db.prepare("SELECT stats FROM legos WHERE grain='atom' ORDER BY start_ts").all();
        return rows.map((r) => (JSON.parse(r.stats).event_ids || []).length);
      })();

      console.log(JSON.stringify({
        liveNarratedAtoms,
        atomStateAfterPass,
        atomCountAfterPass,
        atomEventCountAfterPass,
        itemDoneEmitted,
        dayState,
        atomCountAfterStraggler,
        atomEventCountAfterStraggler,
      }));
    `);

    // --- The day walk did NOT narrate the pending atom (LIVE unchanged) ---
    expect(result.liveNarratedAtoms).toBe(0);          // no atom narrated this pass
    expect(result.atomStateAfterPass).toBe("pending"); // atom stays not-done / out of the done-tree
    expect(result.atomCountAfterPass).toBe(1);         // exactly one atom so far
    expect(result.atomEventCountAfterPass).toBe(1);    // holding its single event
    expect(result.itemDoneEmitted).toBe(0);            // no item_done emitted for it
    expect(result.dayState).toBe("done");              // the day still narrated (from no done children → empty)

    // --- The straggler EXTENDED the pending atom rather than splitting ---
    expect(result.atomCountAfterStraggler).toBe(1);    // STILL one atom — extended, not split
    expect(result.atomEventCountAfterStraggler).toEqual([2]); // both events in the one atom
  });
});
