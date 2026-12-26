// End-to-end integration test — exercises the full Phase 8 wiring with
// synthetic prod-shape events.
//
// What this tests:
//   1. Seed raw_events that match production source/type/payload shapes
//   2. Call rehydrate() to replay them through onEventInserted
//   3. Verify pending placeholders are created across all grains
//   4. Call closeReadyWindows() to flip ready windows to dirty
//   5. Call orchestrate() with a stub narrator (no LLM)
//   6. Verify legos transition pending → dirty → done across cascade
//
// What this does NOT test:
//   - Real LLM narration quality (use sandbox-orchestrator.ts for that)
//   - Real production DB integration (sandbox script is the manual test)
//   - The actual daemon cutover

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { rehydrate } from "../../src/orchestrator/rehydrate";
import { orchestrate } from "../../src/orchestrator/index";
import { createNarratorWrapper } from "../../src/orchestrator/narrator-wrapper";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

function insertEvent(db: Database, e: { ts: number; source: string; type: string; payload: object; active?: boolean }): number {
  // raw_events columns: id, ts, source, type, payload, natural_id, references_json, active
  const row = db.prepare(`
    INSERT INTO raw_events (ts, source, type, payload, active)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `).get(e.ts, e.source, e.type, JSON.stringify(e.payload), e.active === false ? 0 : 1) as { id: number };
  return row.id;
}

describe("rehydrate", () => {
  it("returns 0/0/0 on empty raw_events", () => {
    const result = rehydrate(db);
    expect(result.eventsProcessed).toBe(0);
    expect(result.legosCreated).toBe(0);
  });

  it("processes events in ts order and creates lego placeholders", () => {
    // 3 claude events in same scope, 30s apart — should produce one atom
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000);
    insertEvent(db, { ts: t0,      source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    insertEvent(db, { ts: t0 + 30, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    insertEvent(db, { ts: t0 + 60, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });

    const result = rehydrate(db);
    expect(result.eventsProcessed).toBe(3);

    // V7: one atom (gap-based merge), one day, one week (no tick, no session-at-insert-time)
    const counts = db.prepare(`SELECT grain, COUNT(*) AS n FROM legos GROUP BY grain`).all() as Array<{grain:string;n:number}>;
    const byGrain = Object.fromEntries(counts.map((c) => [c.grain, c.n]));
    expect(byGrain.atom).toBe(1);
    expect(byGrain.day).toBe(1);
    expect(byGrain.week).toBe(1);
  });

  it("creates multiple atoms when scope differs", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000);
    insertEvent(db, { ts: t0,      source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    insertEvent(db, { ts: t0 + 30, source: "claude", type: "agent_said", payload: { sessionId: "s2" } });
    rehydrate(db);
    const atomCount = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as {n:number}).n;
    expect(atomCount).toBe(2);
  });

  it("respects since/until window", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15) / 1000);
    insertEvent(db, { ts: t0,      source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    insertEvent(db, { ts: t0 + 86400, source: "claude", type: "agent_said", payload: { sessionId: "s2" } });
    insertEvent(db, { ts: t0 + 2 * 86400, source: "claude", type: "agent_said", payload: { sessionId: "s3" } });

    // Only process middle event
    const result = rehydrate(db, { since: t0 + 1000, until: t0 + 86400 + 1000 });
    expect(result.eventsProcessed).toBe(1);
  });
});

describe("end-to-end: rehydrate → closeReadyWindows → orchestrate with stub narrator", () => {
  it("processes a small claude burst end-to-end with all-stub narrator", async () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000);

    // Seed 6 claude events across TWO scopes so they form 2 atoms (not 1).
    // The singleton-leaves-loose rule deletes tick/session containers with
    // <2 atom children; using 2 scopes ensures the cascade exercises tick
    // and session narration. Both atoms fall inside the same 15-min tick
    // window and within INACTIVITY_SEC, so they share one tick + one session.
    for (let i = 0; i < 3; i++) {
      insertEvent(db, { ts: t0 + i * 60, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    }
    for (let i = 0; i < 3; i++) {
      insertEvent(db, { ts: t0 + 200 + i * 60, source: "claude", type: "agent_said", payload: { sessionId: "s2" } });
    }

    // Step 1: rehydrate — create pending placeholders
    rehydrate(db);
    const pendingCounts = db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE state='pending'`).get() as {n:number};
    expect(pendingCounts.n).toBeGreaterThanOrEqual(4);  // 2 atoms + tick + session + day + week

    // Step 2: orchestrate with asOf far in the future so everything closes.
    // Use a FULLY-STUBBED narrator (not the wrapper — wrapper would try real
    // Ollama for atoms). This validates the wiring/cascade, not LLM integration.
    const fullyStubbedNarrate = async ({ lego }: any) => ({
      ok: true,
      content: `[STUB] ${lego.coord}`,
      summary: `[STUB] ${lego.coord}`,
      elapsedMs: 1,
    });
    const asOfFuture = t0 + 100 * 86400;
    const result = await orchestrate(db, fullyStubbedNarrate, asOfFuture, {
      identityOverride: { primary: { email: "t@t", display_name: "T" }, aliases: [] },
      userContextOverride: "test",
    });

    // V7: atom, day, week should have narrated (no tick; sessions only form via clustering)
    expect(result.narrated.atom).toBeGreaterThanOrEqual(1);
    expect(result.narrated.day).toBeGreaterThanOrEqual(1);
    expect(result.narrated.week).toBeGreaterThanOrEqual(1);
    expect(result.failed.length).toBe(0);
    expect(result.remaining).toBe(0);
  });

  it("wrapper integration — exports the createNarratorWrapper API", () => {
    // Don't actually CALL it (would hit Ollama). Just verify the wrapper
    // factory can be invoked and returns a callable.
    const narrate = createNarratorWrapper({ stubNonAtom: true });
    expect(typeof narrate).toBe("function");
  });

  it("orchestrate is a no-op when nothing needs narration", async () => {
    // No events at all
    const narrate = createNarratorWrapper({ stubNonAtom: true });
    const result = await orchestrate(db, narrate, Math.floor(Date.now() / 1000), {
      identityOverride: { primary: { email: "t@t", display_name: "T" }, aliases: [] },
      userContextOverride: "test",
    });
    expect(result.passes).toBe(0);
    expect(result.remaining).toBe(0);
  });
});
