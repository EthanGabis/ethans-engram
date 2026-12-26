// Exercises the new orchestratorReplay function in scripts/daemon.ts.
//
// Boots a v6 schema DB, inserts events via insertEvent (with the orchestrator
// gate on), then calls orchestratorReplay with stubbed narration. Verifies
// the ReplayResult shape, that dirty legos drain, and that the DrainResult →
// ReplayResult adapter populates all 5 grain counts.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { applyV6Schema } from "../../src/orchestrator/schema";
import { insertEvent } from "../../src/db/index";
import { orchestratorReplay } from "../../scripts/daemon";
import { _resetTZForTest, setSimulatedTime, clearSimulatedTime } from "../../src/clock";
import type { Event } from "../../src/types";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
let savedFlag: string | undefined;
let savedStubAllFlag: string | undefined;

beforeEach(() => {
  db = new Database(":memory:");
  applyV6Schema(db);
  savedFlag = process.env.ENGRAM_ORCHESTRATOR;
  savedStubAllFlag = process.env.ENGRAM_ORCHESTRATOR_STUB_ALL;
  // Both gates must be on: insertEvent uses ENGRAM_ORCHESTRATOR; orchestrator
  // uses ENGRAM_ORCHESTRATOR_STUB_ALL to skip ALL LLM calls including atom
  // narration so this test runs hermetic (no Ollama dependency).
  process.env.ENGRAM_ORCHESTRATOR = "1";
  process.env.ENGRAM_ORCHESTRATOR_STUB_ALL = "1";
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
  else process.env.ENGRAM_ORCHESTRATOR = savedFlag;
  if (savedStubAllFlag === undefined) delete process.env.ENGRAM_ORCHESTRATOR_STUB_ALL;
  else process.env.ENGRAM_ORCHESTRATOR_STUB_ALL = savedStubAllFlag;
  clearSimulatedTime();
  db.close();
});

function makeEvent(tsOffset: number, type: string): Event {
  return {
    ts: Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000) + tsOffset,
    source: "claude",
    type,
    payload: { sessionId: "s1" },
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
  };
}

describe("orchestratorReplay — daemon ↔ orchestrator bridge", () => {
  it("returns a ReplayResult shape with all grain counts populated", async () => {
    // Insert two non-fresh-start events so they form one atom (agent_said
    // doesn't split atoms; user_said does).
    insertEvent(db, makeEvent(0, "agent_said"));
    insertEvent(db, makeEvent(30, "agent_said"));

    // asOf must be past ALL grain boundaries: atom + tick close within
    // minutes, session within 45min (INACTIVITY_SEC), but day closes at
    // midnight and week at next Sunday midnight. 30 days later guarantees
    // every window has elapsed.
    const farFuture = Math.floor(Date.UTC(2026, 5, 15, 0, 0, 0) / 1000);
    setSimulatedTime(farFuture);

    const result = await orchestratorReplay(db, farFuture);

    // Shape assertions — these are the contract the daemon's TickResult shaper
    // depends on.
    expect(typeof result.events_processed).toBe("number");
    expect(typeof result.atoms_narrated).toBe("number");
    expect(typeof result.sessions_narrated).toBe("number");
    expect(typeof result.days_narrated).toBe("number");
    expect(typeof result.weeks_narrated).toBe("number");
    expect(typeof result.dirty_backlog_remaining).toBe("number");
  });

  it("drains pending → done across all grains with stub narrator", async () => {
    insertEvent(db, makeEvent(0, "agent_said"));
    insertEvent(db, makeEvent(30, "agent_said"));

    // 30 days past the event to guarantee day + week boundaries have closed.
    const farFuture = Math.floor(Date.UTC(2026, 5, 15, 0, 0, 0) / 1000);
    setSimulatedTime(farFuture);

    await orchestratorReplay(db, farFuture);

    // After the drain, no legos should remain dirty (stub narrator never
    // fails, so everything transitions pending → dirty → done).
    const stillDirty = db.query(
      `SELECT COUNT(*) as c FROM legos WHERE state IN ('pending','dirty')`,
    ).get() as { c: number };
    expect(stillDirty.c).toBe(0);

    // Every stored grain is done. Clusters are built inside the real day
    // handler, so the stub narrator produces no session rows.
    const doneByGrain = db.query(
      `SELECT grain, COUNT(*) as c FROM legos WHERE state = 'done' GROUP BY grain`,
    ).all() as Array<{ grain: string; c: number }>;
    const byGrain = new Map(doneByGrain.map((g) => [g.grain, g.c]));
    expect(byGrain.get("atom")).toBeGreaterThan(0);
    expect(byGrain.get("day")).toBeGreaterThan(0);
    expect(byGrain.get("week")).toBeGreaterThan(0);
  });

  it("returns zero counts when there is nothing dirty (early-exit path)", async () => {
    // No events inserted — orchestrate's early-return path should fire.
    const now = Math.floor(Date.UTC(2026, 4, 15, 19, 0, 0) / 1000);
    const result = await orchestratorReplay(db, now);
    expect(result.atoms_narrated).toBe(0);
    expect(result.sessions_narrated).toBe(0);
    expect(result.days_narrated).toBe(0);
    expect(result.weeks_narrated).toBe(0);
    expect(result.dirty_backlog_remaining).toBe(0);
  });
});
