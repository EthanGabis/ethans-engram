// Phase 2 — catchup per-day drain loop (LIVE unchanged). Tests T5, T6.
//
// Drives the REAL orchestrate() → drainDirty() with the production narrator
// wrapper, faking ONLY the Ollama HTTP call (mock.module on ollama-json, in an
// isolated subprocess). Events are seeded the production way via insertEvent
// (ENGRAM_ORCHESTRATOR=1 → onEventInserted creates pending atom/day/week
// placeholders). A simulated `asOf` controls which windows close.
//
// T5 (catchup, dayPartitioned:true): atoms of day N narrate cluster-by-cluster
//   inside day N's handler; day N fully precedes N+1; weeks last; re-run = no-op.
// T6 (live, dayPartitioned:false): one dirty atom + pending day → the atom
//   narrates in the atom phase immediately; the day handler is NOT run that
//   pass; a later day-close SKIPS the now-done atom.

import { describe, it, expect } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";

function dayMidnight(dayIdx: number): number {
  return Math.floor(Date.UTC(2026, 4, 20 + dayIdx, 0, 0, 0) / 1000);
}

// Shared prelude: stub Ollama, boot schema DB, helpers to seed events the
// production way and to build the wrapper + a SHARED progress recorder threaded
// into BOTH the wrapper (item_done/cluster_done) and drainDirty (day_start/
// day_done) — exactly how orchestratorReplay wires it.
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

    function ev(ts, type) {
      return insertEvent(db, { ts, source: "claude", type: type ?? "agent_said", payload: { sessionId: "s1", text: "t" }, subjects: [{ id: "ethan", kind: "person", role: "actor" }] });
    }

    // Drive orchestrate with the production wrapper; the SAME recorder receives
    // both wrapper-emitted and drain-emitted progress events. narrateLeaves
    // tracks dayPartitioned EXACTLY as orchestratorReplay wires it in the daemon
    // (catchup → narrate leaves in the day walk; live → leave them to the atom
    // phase). This is what makes T6 a real LIVE-path test.
    const progress = [];
    function recorder(e) { progress.push(e); }
    async function runOrchestrate(asOf, dayPartitioned) {
      const narrate = createNarratorWrapper({ onProgress: recorder, narrateLeaves: dayPartitioned === true });
      return await orchestrate(db, narrate, asOf, { dayPartitioned, onProgress: recorder });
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
  if (proc.exitCode !== 0) throw new Error(`catchup-day-order subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("Phase 2 — catchup per-day drain loop", () => {
  it("T5: catchup (dayPartitioned:true) narrates day-by-day; atoms cluster-by-cluster within a day; weeks last; re-run = no-op", () => {
    const result = runSubprocess(`
      const D0 = ${dayMidnight(0)}, D1 = ${dayMidnight(1)}, D2 = ${dayMidnight(2)};
      // Two sessions per day (~08:00 + ~15:00, each 3 events 5min apart).
      for (const D of [D0, D1, D2]) {
        for (const base of [8 * 3600, 15 * 3600]) {
          for (let i = 0; i < 3; i++) ev(D + base + i * 300, "agent_said");
        }
      }
      // asOf past the ENCLOSING WEEK's Sunday boundary so the week lego also
      // closes (closeReadyWindows flips a week only when end_ts <= asOf; a
      // mid-week asOf leaves the week legitimately pending). 2026-05-20..22 sit
      // in the week of Sun 2026-05-17 → 2026-05-24. Anchor just past that.
      const weekEnd = ${Math.floor(Date.UTC(2026, 4, 24, 0, 0, 0) / 1000)};
      const asOf = weekEnd + 3600;
      setSimulatedTime(asOf);

      const r = await runOrchestrate(asOf, true);

      // 1) day_start events appear in ascending day order.
      const dayStarts = progress.filter((p) => p.kind === "day_start").map((p) => p.start_ts);
      const dayStartsAscending = dayStarts.every((t, i) => i === 0 || dayStarts[i - 1] < t);

      // 2) Day N fully precedes N+1: between a day_start and its matching
      //    day_done, no OTHER day_start appears (days don't interleave).
      let daysDoNotInterleave = true;
      for (let i = 0; i < progress.length; i++) {
        if (progress[i].kind === "day_start") {
          const dc = progress[i].coord;
          let j = i + 1;
          for (; j < progress.length; j++) {
            if (progress[j].kind === "day_done" && progress[j].coord === dc) break;
            if (progress[j].kind === "day_start") { daysDoNotInterleave = false; break; }
          }
        }
      }

      // 3) All item_done are globally start_ts-ascending (prior-context precond).
      const itemTs = progress.filter((p) => p.kind === "item_done").map((p) => p.start_ts);
      const itemsAscending = itemTs.every((t, i) => i === 0 || itemTs[i - 1] <= t);

      // 4) Weeks last — no week-grain narration is interleaved with days here;
      //    we assert the week lego is done and every atom/day done.
      const stillDirty = db.prepare("SELECT COUNT(*) n FROM legos WHERE state IN ('pending','dirty')").get().n;
      const doneByGrain = {};
      for (const row of db.prepare("SELECT grain, COUNT(*) n FROM legos WHERE state='done' GROUP BY grain").all()) doneByGrain[row.grain] = row.n;

      // 5) Re-run with the SAME asOf → no-op (nothing dirty; all reused).
      progress.length = 0;
      const r2 = await runOrchestrate(asOf, true);
      const secondNarrated = r2.narrated.atom + r2.narrated.session + r2.narrated.day + r2.narrated.week;
      const secondProgress = progress.length;

      console.log(JSON.stringify({
        dayStartCount: dayStarts.length,
        dayStartsAscending, daysDoNotInterleave, itemsAscending,
        stillDirty, doneByGrain,
        firstAtoms: r.narrated.atom, firstDays: r.narrated.day, firstWeeks: r.narrated.week,
        secondNarrated, secondProgress,
      }));
    `);
    expect(result.dayStartCount).toBe(3);                  // exactly 3 days
    expect(result.dayStartsAscending).toBe(true);
    expect(result.daysDoNotInterleave).toBe(true);
    expect(result.itemsAscending).toBe(true);
    expect(result.stillDirty).toBe(0);                     // fully drained
    expect(result.doneByGrain.atom).toBeGreaterThan(0);
    expect(result.doneByGrain.day).toBe(3);
    expect(result.doneByGrain.week).toBeGreaterThanOrEqual(1);
    expect(result.firstDays).toBe(3);
    // Idempotent re-run: zero narration, zero progress emitted.
    expect(result.secondNarrated).toBe(0);
    expect(result.secondProgress).toBe(0);
  });

  it("T6: live (dayPartitioned:false) narrates the atom, then its completion narrates the day the SAME pass (markContainerDirty flips the open day); after midnight nothing re-narrates", () => {
    const result = runSubprocess(`
      const D0 = ${dayMidnight(0)};
      // One session (3 events) at 08:00. Atom gap_sec for claude is finite, so
      // an asOf a few hours later closes the atom but NOT the day (day closes at
      // next midnight). That gives a dirty atom + a still-pending day.
      for (let i = 0; i < 3; i++) ev(D0 + 8 * 3600 + i * 300, "agent_said");

      const midday = D0 + 12 * 3600;   // past the atom's close, BEFORE day midnight
      setSimulatedTime(midday);
      const r1 = await runOrchestrate(midday, false);   // LIVE branch

      const dayStateMid = db.prepare("SELECT state FROM legos WHERE grain='day'").get().state;
      const atomDoneMid = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom' AND state='done'").get().n;
      const dayStartsMid = progress.filter((p) => p.kind === "day_start").length;
      // Atom narrated in the atom phase, summary present.
      const atomNarratedMid = r1.narrated.atom >= 1;

      // Now advance past midnight so the day closes; re-run LIVE.
      progress.length = 0;
      const afterMidnight = D0 + 86400 + 3600;
      setSimulatedTime(afterMidnight);
      const r2 = await runOrchestrate(afterMidnight, false);

      // The day already narrated mid-day (above) and the atom is done, so this
      // after-midnight pass finds nothing dirty and narrates nothing.
      const secondAtomNarrations = r2.narrated.atom;
      const dayDoneAfter = db.prepare("SELECT state FROM legos WHERE grain='day'").get().state;
      const doneAtoms = db.prepare("SELECT COUNT(*) n FROM legos WHERE grain='atom' AND state='done'").get().n;

      console.log(JSON.stringify({
        dayStateMid, atomDoneMid, dayStartsMid, atomNarratedMid,
        secondAtomNarrations, dayDoneAfter, doneAtoms,
        secondDays: r2.narrated.day,
      }));
    `);
    // During the live midday pass: the atom narrates in the atom phase, then its
    // completion dirties the open (pending) day via markContainerDirty and the
    // day narrates the SAME pass — so the day is already done mid-day.
    expect(result.atomNarratedMid).toBe(true);
    expect(result.atomDoneMid).toBeGreaterThanOrEqual(1);
    expect(result.dayStateMid).toBe("done");
    expect(result.dayStartsMid).toBe(0);   // dayPartitioned:false → no day_start ever
    // After midnight: nothing changed (day already narrated mid-day, atom done),
    // so the second pass narrates nothing.
    expect(result.secondAtomNarrations).toBe(0);
    expect(result.secondDays).toBe(0);
    expect(result.dayDoneAfter).toBe("done");
  });
});
