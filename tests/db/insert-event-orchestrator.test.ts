// The ENGRAM_ORCHESTRATOR gate in insertEvent.
//
//   1. unset: atom, day and week placeholders. Sessions are created later, by the day narration.
//   2. "1": the same.
//   3. "0": the legacy cascadeDirty, which creates no atom row.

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
    // No session and no tick at insert time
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
    // A session is not in the returned list, and no "T-" coord exists.
    delete process.env.ENGRAM_ORCHESTRATOR;
    const result = insertEvent(db, makeEvent());
    const dirtiedKinds = new Set(result.dirtied.map((c) => c[0]));
    expect(dirtiedKinds.has("A")).toBe(true);
    expect(dirtiedKinds.has("D")).toBe(true);
    expect(dirtiedKinds.has("W")).toBe(true);
    expect(dirtiedKinds.has("T")).toBe(false); // tick gone
  });

  it("explicit ENGRAM_ORCHESTRATOR=0: falls back to legacy cascadeDirty, NO atom is created", () => {
    // The legacy cascadeDirty deletes the covering atom and does not create it again. The missing atom
    // row shows that the orchestrator path did not run.
    process.env.ENGRAM_ORCHESTRATOR = "0";
    try {
      insertEvent(db, makeEvent());
    } catch {
      // The legacy path writes state='empty', which the CHECK constraint of this schema rejects.
    }
    const atoms = db.query(`SELECT COUNT(*) as c FROM legos WHERE grain='atom'`).get() as { c: number };
    expect(atoms.c).toBe(0);
  });
});
