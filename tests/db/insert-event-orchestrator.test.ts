// Tests the ENGRAM_ORCHESTRATOR gate in src/db/index.ts insertEvent.
//
// After Phase 11 the gate is default-ON (ENGRAM_ORCHESTRATOR !== "0"). The
// only way to drop back to legacy cascadeDirty is the explicit opt-out
// ENGRAM_ORCHESTRATOR="0". After Phase 9 (ensureSessionForEvent deleted) and
// Phase 11 (tick grain dropped), onEventInserted creates THREE grain
// placeholders: atom + day + week. Sessions are scratchpad outputs of the
// day handler, not insert-time placeholders. This file pins:
//   1. default-on: atom + day + week placeholders created.
//   2. explicit "1" still routes to orchestrator (back-compat).
//   3. explicit "0" falls back to legacy cascadeDirty → NO atom row.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { applyV6Schema } from "../../src/orchestrator/schema";
import { insertEvent } from "../../src/db/index";
import { _resetTZForTest } from "../../src/clock";
import type { Event } from "../../src/types";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
let savedFlag: string | undefined;

beforeEach(() => {
  db = new Database(":memory:");
  applyV6Schema(db);
  savedFlag = process.env.ENGRAM_ORCHESTRATOR;
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
  else process.env.ENGRAM_ORCHESTRATOR = savedFlag;
  db.close();
});

function makeEvent(): Event {
  return {
    ts: Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000),
    source: "claude",
    type: "user_said",
    payload: { text: "hello", sessionId: "s1" },
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
  };
}

describe("insertEvent — orchestrator gate (default-ON after Phase 11)", () => {
  it("default (env unset): routes through orchestrator, creates atom + day + week as 'pending'", () => {
    delete process.env.ENGRAM_ORCHESTRATOR;
    const result = insertEvent(db, makeEvent());
    expect(result.inserted).toBe(true);

    const grains = db.query(`SELECT grain, state FROM legos ORDER BY grain`).all() as Array<{
      grain: string;
      state: string;
    }>;
    const byGrain = new Map(grains.map((g) => [g.grain, g.state]));

    expect(byGrain.get("atom")).toBe("pending");
    expect(byGrain.get("day")).toBe("pending");
    expect(byGrain.get("week")).toBe("pending");
    // No session created at insert-time (Phase 9: ensureSessionForEvent deleted)
    // No tick created at all (Phase 11: tick grain dropped)
    expect(byGrain.has("session")).toBe(false);
    expect(byGrain.has("tick")).toBe(false);
  });

  it("explicit ENGRAM_ORCHESTRATOR=1: same behavior as default (back-compat)", () => {
    process.env.ENGRAM_ORCHESTRATOR = "1";
    const result = insertEvent(db, makeEvent());
    expect(result.inserted).toBe(true);

    const atoms = db.query(`SELECT COUNT(*) as c FROM legos WHERE grain='atom'`).get() as { c: number };
    expect(atoms.c).toBe(1);
  });

  it("dirtied[] contains atom + day + week (session intentionally omitted; tick dropped in Phase 11)", () => {
    // onEventInserted's contract: ensureSessionForEvent creates/extends the
    // session lego but does NOT push to affected[]. The session lives in the
    // legos table; it's just not surfaced in the returned dirtied list.
    // Tick is dropped entirely in Phase 11 so no "T-" coord ever appears.
    delete process.env.ENGRAM_ORCHESTRATOR;
    const result = insertEvent(db, makeEvent());
    const dirtiedKinds = new Set(result.dirtied.map((c) => c[0]));
    expect(dirtiedKinds.has("A")).toBe(true);
    expect(dirtiedKinds.has("D")).toBe(true);
    expect(dirtiedKinds.has("W")).toBe(true);
    expect(dirtiedKinds.has("T")).toBe(false); // tick gone
  });

  it("explicit ENGRAM_ORCHESTRATOR=0: falls back to legacy cascadeDirty, NO atom is created", () => {
    // The legacy cascadeDirty path's "atom gap" — it deletes the covering atom
    // but never recreates it. On a v6 schema DB cascadeDirty's 'empty' state
    // also fails the CHECK constraint; either way no atom row exists, proving
    // the orchestrator path was bypassed.
    process.env.ENGRAM_ORCHESTRATOR = "0";
    try {
      insertEvent(db, makeEvent());
    } catch {
      // CHECK constraint failures on v6 schema are expected for the legacy
      // path (it writes state='empty', not in the v6 enum).
    }
    const atoms = db.query(`SELECT COUNT(*) as c FROM legos WHERE grain='atom'`).get() as { c: number };
    expect(atoms.c).toBe(0);
  });
});
