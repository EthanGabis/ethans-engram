// system_state['narrating'] tells a UI which lego is narrated at the moment.
//
//  1. In process: makeNarratingSignal and clearNarrating write the shape that the UI expects
//     ([{coord,grain,ts}] / '[]').
//  2. In a subprocess: the real narrator wrapper narrates a day, and the stub in place of the Ollama
//     call reads the signal while it runs. The signal must name the right coord and grain, and it must
//     be '[]' afterwards, also when an atom fails before the model is called.
//
// mock.module applies to the whole process, so each scenario runs in its own `bun -e` child.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { applyOrchestratorSchema } from "../../src/orchestrator/schema";
import { getState } from "../../src/db";
import { makeNarratingSignal, clearNarrating } from "../../src/orchestrator/narrating-signal";

// ---------------------------------------------------------------------------
// 1. UNIT — helper semantics, in-process (no narration).
// ---------------------------------------------------------------------------

describe("narrating-signal helpers", () => {
  it("set() writes [{coord,grain,ts}]; clear()/clearNarrating() write '[]'", () => {
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);
    const sig = makeNarratingSignal(db);

    // Unset before any write.
    expect(getState(db, "narrating")).toBeUndefined();

    const before = Math.floor(Date.now() / 1000);
    sig.set("A-2026-05-31T09:14:02", "atom");
    const after = Math.floor(Date.now() / 1000);

    const v = JSON.parse(getState(db, "narrating")!);
    expect(Array.isArray(v)).toBe(true);
    expect(v.length).toBe(1);
    expect(v[0].coord).toBe("A-2026-05-31T09:14:02");
    expect(v[0].grain).toBe("atom");
    expect(typeof v[0].ts).toBe("number");
    expect(v[0].ts).toBeGreaterThanOrEqual(before);
    expect(v[0].ts).toBeLessThanOrEqual(after);

    // set() overwrites the single-row key (no accumulation).
    sig.set("S-2026-05-31T20:55", "session");
    const v2 = JSON.parse(getState(db, "narrating")!);
    expect(v2.length).toBe(1);
    expect(v2[0].coord).toBe("S-2026-05-31T20:55");
    expect(v2[0].grain).toBe("session");

    // clear() → idle.
    sig.clear();
    expect(getState(db, "narrating")).toBe("[]");

    // clearNarrating() (the daemon-boot reset) → idle from any prior value.
    sig.set("D-2026-05-31", "day");
    expect(getState(db, "narrating")).not.toBe("[]");
    clearNarrating(db);
    expect(getState(db, "narrating")).toBe("[]");

    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. INTEGRATION — subprocess harness (mirrors day-walk-narrate.test.ts).
// ---------------------------------------------------------------------------

const REPO_ROOT = import.meta.dir + "/../..";

// A day at UTC midnight; three well-separated sessions → DP splits into clusters.
const DAY_COORD = "D-2026-05-22";
const DAY_START = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
const DAY_END = DAY_START + 86400;
const WEEK_COORD = "W-2026-05-17";
const WEEK_START = Math.floor(Date.UTC(2026, 4, 17, 0, 0, 0) / 1000);
const SESSION_STARTS_SEC = [8 * 3600, 11 * 3600 + 25 * 60, 14 * 3600 + 50 * 60];

function prelude(): string {
  return `
    import { mock } from "bun:test";

    // The stub records system_state['narrating'] AT CALL TIME (i.e. while a
    // narration is in flight) so we can prove the signal is set AROUND the real
    // narrate call, not merely settable. \`db\` is initialized before any
    // narration runs, so the closure reference is safe.
    const duringCall = [];
    const stubCall = async (_system, _user) => {
      try { duringCall.push(getState(db, "narrating") ?? null); }
      catch (e) { duringCall.push("ERR:" + (e && e.message)); }
      return { ok: true, result: { raw: JSON.stringify({ summary: "stub headline", cite: "#1" }), ms: 1, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 } };
    };
    mock.module("${REPO_ROOT}/src/narrate/ollama-json", () => ({
      callOllamaForAtom: stubCall,
      callOllamaForGrain: stubCall,
    }));

    import { Database } from "bun:sqlite";
    import { applyOrchestratorSchema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest } from "${REPO_ROOT}/src/clock";
    import { serializeCoord } from "${REPO_ROOT}/src/orchestrator/coord";
    import { getState } from "${REPO_ROOT}/src/db";
    import { makeNarratingSignal } from "${REPO_ROOT}/src/orchestrator/narrating-signal";
    import { createNarratorWrapper } from "${REPO_ROOT}/src/orchestrator/narrator-wrapper";
    import { getLegoByCoord, transitionToDirty, markFailed } from "${REPO_ROOT}/src/orchestrator/lego";

    _resetTZForTest();
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);

    const DAY_COORD = ${JSON.stringify(DAY_COORD)};
    const DAY_START = ${DAY_START};
    const DAY_END = ${DAY_END};
    const SESSION_STARTS_SEC = ${JSON.stringify(SESSION_STARTS_SEC)};

    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'day', ?, ?, 'dirty', 0, strftime('%s','now'))").run(DAY_COORD, DAY_START, DAY_END);
    db.prepare("INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts) VALUES (?, 'week', ?, ?, 'pending', 0, strftime('%s','now'))").run(${JSON.stringify(WEEK_COORD)}, ${WEEK_START}, ${WEEK_START} + 7 * 86400);

    let nextEventId = 1;
    function seedAtom(coord, ts, state) {
      const eid = nextEventId++;
      db.prepare("INSERT INTO raw_events (id, ts, source, type, payload, active) VALUES (?, ?, 'claude', 'agent_said', ?, 1)")
        .run(eid, ts, JSON.stringify({ sessionId: "s1", text: "did thing " + eid }));
      db.prepare("INSERT INTO event_subjects (event_id, subject_id, subject_kind, subject_role) VALUES (?, 'nora', 'person', 'actor')").run(eid);
      db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, scope_key, parent_coord, stats, updated_ts)
                  VALUES (?, 'atom', ?, ?, ?, 0, 'claude|s1', ?, ?, strftime('%s','now'))\`)
        .run(coord, ts, ts, state, DAY_COORD, JSON.stringify({ event_ids: [eid] }));
      return coord;
    }

    // Build the production wrapper WITH a real signal bound to db. narrateLeaves:
    // true → CATCHUP semantics (the day walk narrates pending leaf atoms), the
    // path the daemon uses with the signal wired.
    const signal = makeNarratingSignal(db);
    const narrate = createNarratorWrapper({ signal, narrateLeaves: true });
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
    throw new Error(`narrating-signal subprocess failed (exit ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  return JSON.parse(lines[lines.length - 1]!);
}

describe("narrating-signal flips during narration and clears after (real wrapper, stubbed model)", () => {
  it("publishes the correct coord+grain DURING each narration and resets to '[]' after the day walk", () => {
    const result = runSubprocess(`
      // 18 pending atoms across 3 sessions → forces clusters; exercises the
      // atom, cluster, AND day signal sites.
      for (const sStart of SESSION_STARTS_SEC) {
        for (let i = 0; i < 6; i++) {
          const ts = DAY_START + sStart + i * 300;
          seedAtom(serializeCoord("atom", ts), ts, "pending");
        }
      }
      const res = await runDay();
      const afterRun = getState(db, "narrating");

      const parsed = duringCall.map((v) => { try { return JSON.parse(v); } catch { return v; } });
      const prefixByGrain = { atom: "A-", session: "S-", day: "D-", week: "W-" };
      const nowS = Math.floor(Date.now() / 1000);

      // Every capture: a length-1 array with a non-empty coord (signal was SET,
      // never idle, while a narration was in flight).
      const allSetDuring = parsed.every((p) => Array.isArray(p) && p.length === 1 && p[0] && typeof p[0].coord === "string" && p[0].coord.length > 0);
      // The coord's grain prefix matches the published grain (the signal tracks
      // WHICH node is narrating, not just THAT something is).
      const coordMatchesGrain = parsed.every((p) => Array.isArray(p) && p[0] && typeof p[0].grain === "string" && p[0].coord.startsWith(prefixByGrain[p[0].grain] ?? "@@"));
      // ts is unix-seconds, recent (UI staleness gate is 30s; allow slack).
      const tsRecent = parsed.every((p) => Array.isArray(p) && p[0] && typeof p[0].ts === "number" && (nowS - p[0].ts) >= 0 && (nowS - p[0].ts) < 600);

      const grains = parsed.map((p) => (Array.isArray(p) && p[0]) ? p[0].grain : null);
      const sawAtom = grains.includes("atom");
      const sawSession = grains.includes("session");
      const sawDay = parsed.some((p) => Array.isArray(p) && p[0] && p[0].grain === "day" && p[0].coord === DAY_COORD);

      console.log(JSON.stringify({
        ok: res.ok,
        callCount: duringCall.length,
        allSetDuring, coordMatchesGrain, tsRecent,
        sawAtom, sawSession, sawDay,
        afterRun,
      }));
    `);

    expect(result.ok).toBe(true);
    // 18 atoms + ≥1 cluster + 1 day → at least 20 model calls captured.
    expect(result.callCount).toBeGreaterThanOrEqual(20);
    expect(result.allSetDuring).toBe(true);
    expect(result.coordMatchesGrain).toBe(true);
    expect(result.tsRecent).toBe(true);
    expect(result.sawAtom).toBe(true);
    expect(result.sawSession).toBe(true);
    expect(result.sawDay).toBe(true);
    // The `finally` cleared the pointer once the whole walk finished.
    expect(result.afterRun).toBe("[]");
  });

  it("clears to '[]' even when an atom narration permanently fails (the finally always runs)", () => {
    const result = runSubprocess(`
      // A single oversize atom (>50K payload) → narrateAtomGrain rejects
      // pre-flight (permanent). The signal is SET before that call and the
      // \`finally\` must still clear it — the model stub is never even reached.
      const aTs = DAY_START + SESSION_STARTS_SEC[0];
      const aCoord = serializeCoord("atom", aTs);
      const big = "x".repeat(60000);
      const eid = nextEventId++;
      db.prepare("INSERT INTO raw_events (id, ts, source, type, payload, active) VALUES (?, ?, 'claude', 'agent_said', ?, 1)").run(eid, aTs, JSON.stringify({ sessionId: "s1", text: big }));
      db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, scope_key, parent_coord, stats, updated_ts)
                  VALUES (?, 'atom', ?, ?, 'pending', 0, 'claude|s1', ?, ?, strftime('%s','now'))\`)
        .run(aCoord, aTs, aTs, DAY_COORD, JSON.stringify({ event_ids: [eid] }));

      const res = await runDay();
      const afterRun = getState(db, "narrating");
      const aState = getLegoByCoord(db, aCoord).state;

      console.log(JSON.stringify({ ok: res.ok, afterRun, aState }));
    `);

    expect(result.ok).toBe(true);
    expect(result.aState).toBe("failed");
    // Cleared despite the failure path — proves the `finally` fires.
    expect(result.afterRun).toBe("[]");
  });
});
