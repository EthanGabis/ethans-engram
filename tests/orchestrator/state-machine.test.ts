import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import {
  markLegoDirtyByCoord,
  closeReadyWindows,
  propagateUpward,
  onEventInserted,
} from "../../src/orchestrator/state-machine";
import {
  createPending,
  persistNarration,
  getLegoByCoord,
} from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";
import type { Event } from "../../src/types";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

// Helper to insert a raw event and return its assigned id. Schema matches
// production raw_events (no `subjects` column — those live in event_subjects).
function insertRawEvent(db: Database, e: Partial<Event> & { ts: number; source: string; type: string }): number {
  const stmt = db.prepare(`
    INSERT INTO raw_events (ts, source, type, payload, active)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `);
  const active = e.active === false ? 0 : (e.active === true ? 1 : null);
  const row = stmt.get(e.ts, e.source, e.type, JSON.stringify(e.payload ?? {}), active) as { id: number };
  return row.id;
}

describe("markLegoDirtyByCoord", () => {
  it("flips done → dirty and returns true", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 100, end_ts: 200 });
    persistNarration(db, { coord: "S-x", content: "c", summary: "s" });
    expect(markLegoDirtyByCoord(db, "S-x")).toBe(true);
    expect(getLegoByCoord(db, "S-x")?.state).toBe("dirty");
  });

  it("does NOT flip pending → dirty (pending only transitions via closeReadyWindows)", () => {
    // This was the v4 bug: markLegoDirtyByCoord previously accepted pending,
    // causing newly-created placeholders in onEventInserted to flip to dirty
    // immediately — defeating window-closure semantics. Fixed: done-only.
    createPending(db, { coord: "S-x", grain: "session", start_ts: 100, end_ts: 200 });
    expect(markLegoDirtyByCoord(db, "S-x")).toBe(false);
    expect(getLegoByCoord(db, "S-x")?.state).toBe("pending");
  });

  it("returns false for missing coord", () => {
    expect(markLegoDirtyByCoord(db, "X-nope")).toBe(false);
  });

  it("returns false for already-dirty coord (no-op)", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 100, end_ts: 200 });
    markLegoDirtyByCoord(db, "S-x");
    expect(markLegoDirtyByCoord(db, "S-x")).toBe(false);
  });

  it("returns false for failed coord (no auto-recovery)", () => {
    createPending(db, { coord: "S-x", grain: "session", start_ts: 100, end_ts: 200 });
    db.prepare(`UPDATE legos SET state='failed' WHERE coord = ?`).run("S-x");
    expect(markLegoDirtyByCoord(db, "S-x")).toBe(false);
  });
});

describe("closeReadyWindows", () => {
  it("flips atoms whose end_ts + gap_sec < asOf", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 200, gap_sec: 900 });
    createPending(db, { coord: "A-2", grain: "atom", start_ts: 100, end_ts: 200, gap_sec: 900 });
    // asOf = 1101 > 200 + 900 = 1100 — both should close
    const flipped = closeReadyWindows(db, 1101);
    expect(flipped.sort()).toEqual(["A-1", "A-2"]);
    expect(getLegoByCoord(db, "A-1")?.state).toBe("dirty");
  });

  it("does NOT flip atoms whose gap hasn't expired", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 100, end_ts: 200, gap_sec: 900 });
    const flipped = closeReadyWindows(db, 1100);  // exactly at boundary, NOT less-than
    expect(flipped).toEqual([]);
    expect(getLegoByCoord(db, "A-1")?.state).toBe("pending");
  });

  it("flips sessions whose end_ts + INACTIVITY_SEC < asOf", () => {
    // INACTIVITY_SEC = 45 * 60 = 2700 (matches src/grouper/session.ts)
    // Singleton-leaves-loose: seed 2 atoms so the session has >=2 children and
    // actually transitions to dirty (vs. being deleted as a singleton).
    createPending(db, { coord: "S-1", grain: "session", start_ts: 0, end_ts: 100 });
    createPending(db, { coord: "A-S1-a", grain: "atom", start_ts: 0, end_ts: 0 });
    createPending(db, { coord: "A-S1-b", grain: "atom", start_ts: 100, end_ts: 100 });
    // asOf = 100 + 2700 + 1 = 2801 — should close
    const flipped = closeReadyWindows(db, 2801);
    expect(flipped).toContain("S-1");
  });

  it("does NOT flip sessions whose inactivity hasn't expired", () => {
    createPending(db, { coord: "S-1", grain: "session", start_ts: 0, end_ts: 100 });
    // asOf = 100 + 2700 = 2800 — exactly at boundary, strict `<` rejects
    const flipped = closeReadyWindows(db, 2800);
    expect(flipped).not.toContain("S-1");
  });

  it("flips days whose end_ts <= asOf", () => {
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 0, end_ts: 86400 });
    const flipped = closeReadyWindows(db, 86401);
    expect(flipped).toContain("D-2026-05-15");
  });

  it("flips weeks whose end_ts <= asOf", () => {
    createPending(db, { coord: "W-2026-05-10", grain: "week", start_ts: 0, end_ts: 7 * 86400 });
    const flipped = closeReadyWindows(db, 7 * 86400 + 1);
    expect(flipped).toContain("W-2026-05-10");
  });

  it("returns empty array when nothing flips", () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0, gap_sec: 900 });
    expect(closeReadyWindows(db, 500)).toEqual([]);
  });

  it("flips across multiple grains in one call", () => {
    // Days don't have the singleton rule. Atoms close on gap; days close at calendar boundary.
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0, gap_sec: 100 });
    createPending(db, { coord: "A-2", grain: "atom", start_ts: 200, end_ts: 200, gap_sec: 100 });
    createPending(db, { coord: "D-1", grain: "day", start_ts: 0, end_ts: 86400 });
    const flipped = closeReadyWindows(db, 100000);
    expect(flipped).toContain("A-1");
    expect(flipped).toContain("D-1");
  });

  // -------------------------------------------------------------------------
  // Singleton-leaves-loose rule: a tick/session with <2 atom children would
  // render as "(unnarrated · session ...)" in parent timelines, duplicating
  // the lone atom's narration. At close time, the container lego is DELETED;
  // the atom stays as a loose child of the parent day. Atoms themselves are
  // never deleted by this rule — only the tick/session container.
  // -------------------------------------------------------------------------

  it("singleton session (1 atom across full session window) is DELETED; atom remains", () => {
    // Session end_ts is INCLUSIVE (last event ts). Atom at exactly end_ts must
    // count — the new SQL uses <= for the upper bound on sessions.
    createPending(db, { coord: "S-solo", grain: "session", start_ts: 0, end_ts: 100 });
    createPending(db, { coord: "A-solo", grain: "atom", start_ts: 100, end_ts: 100, gap_sec: 60 });
    const flipped = closeReadyWindows(db, 100000);
    expect(flipped).not.toContain("S-solo");
    expect(getLegoByCoord(db, "S-solo")).toBeNull();
    expect(getLegoByCoord(db, "A-solo")).not.toBeNull();
  });

  it("multi-atom session (>=2 atoms) transitions to dirty as before", () => {
    createPending(db, { coord: "S-multi", grain: "session", start_ts: 0, end_ts: 1000 });
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0, gap_sec: 60 });
    createPending(db, { coord: "A-2", grain: "atom", start_ts: 500, end_ts: 500, gap_sec: 60 });
    const flipped = closeReadyWindows(db, 100000);
    expect(flipped).toContain("S-multi");
    expect(getLegoByCoord(db, "S-multi")?.state).toBe("dirty");
  });

  it("empty session (0 atoms) is also DELETED", () => {
    createPending(db, { coord: "S-empty", grain: "session", start_ts: 0, end_ts: 100 });
    const flipped = closeReadyWindows(db, 100000);
    expect(flipped).not.toContain("S-empty");
    expect(getLegoByCoord(db, "S-empty")).toBeNull();
  });

  it("lego_subjects cascade: rows for a deleted singleton session are removed", () => {
    // FK ON DELETE CASCADE on lego_subjects should clean up automatically.
    // INACTIVITY_SEC = 2700. asOf must exceed end_ts + 2700.
    createPending(db, { coord: "S-solo", grain: "session", start_ts: 0, end_ts: 100 });
    createPending(db, { coord: "A-solo", grain: "atom", start_ts: 100, end_ts: 100, gap_sec: 60 });
    db.prepare(`
      INSERT INTO lego_subjects (lego_coord, subject_id, subject_kind, subject_role)
      VALUES (?, ?, ?, ?)
    `).run("S-solo", "user:alice", "user", "author");
    // sanity: row exists before close
    const before = db.prepare(`SELECT COUNT(*) AS n FROM lego_subjects WHERE lego_coord = ?`).get("S-solo") as { n: number };
    expect(before.n).toBe(1);

    closeReadyWindows(db, 100000);
    expect(getLegoByCoord(db, "S-solo")).toBeNull();
    const after = db.prepare(`SELECT COUNT(*) AS n FROM lego_subjects WHERE lego_coord = ?`).get("S-solo") as { n: number };
    expect(after.n).toBe(0);
  });
});

describe("propagateUpward", () => {
  it("session → day: marks parent_coord dirty", () => {
    // V7: sessions point at their day via parent_coord. propagateUpward reads
    // parent_coord directly — no window-cover lookup.
    const dayStart = Math.floor(Date.UTC(2026, 4, 15) / 1000);
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: dayStart, end_ts: dayStart + 86400 });
    persistNarration(db, { coord: "D-2026-05-15", content: "c", summary: "s" });
    propagateUpward(db, {
      coord: "S-2026-05-15T12:00",
      grain: "session",
      start_ts: dayStart + 12 * 3600,
      end_ts: dayStart + 13 * 3600,
      parent_coord: "D-2026-05-15",
    });
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("dirty");
  });

  it("day → week: marks covering week dirty", () => {
    // 2026-05-15 is Friday. Sunday of that week = 2026-05-10.
    const weekStart = Math.floor(Date.UTC(2026, 4, 10) / 1000);
    const dayStart = Math.floor(Date.UTC(2026, 4, 15) / 1000);
    createPending(db, { coord: "W-2026-05-10", grain: "week", start_ts: weekStart, end_ts: weekStart + 7 * 86400 });
    persistNarration(db, { coord: "W-2026-05-10", content: "c", summary: "s" });
    propagateUpward(db, {
      coord: "D-2026-05-15",
      grain: "day",
      start_ts: dayStart,
      end_ts: dayStart + 86400,
    });
    expect(getLegoByCoord(db, "W-2026-05-10")?.state).toBe("dirty");
  });

  it("week: no-op (top of hierarchy)", () => {
    expect(() =>
      propagateUpward(db, { coord: "W-2026-05-10", grain: "week", start_ts: 0, end_ts: 7 * 86400 })
    ).not.toThrow();
  });
});

describe("onEventInserted", () => {
  it("creates pending placeholders for atom + day + week", () => {
    const id = insertRawEvent(db, {
      ts: Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000),
      source: "claude",
      type: "user_said",
      payload: { sessionId: "sess-1" },
      active: true,
    });
    const event: Event = {
      id,
      ts: Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000),
      source: "claude",
      type: "user_said",
      payload: { sessionId: "sess-1" },
      subjects: [],
      active: true,
    };
    const affected = onEventInserted(db, event);

    // V7: atom + day + week (no tick, no session-at-insert-time)
    expect(affected.length).toBeGreaterThanOrEqual(3);

    // Verify each grain exists AND is pending (this would have caught Bug 2 — markLegoDirtyByCoord flipping pending)
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("pending");
    expect(getLegoByCoord(db, "W-2026-05-10")?.state).toBe("pending");
  });

  it("throws on synthetic event (id: undefined)", () => {
    const event: Event = {
      ts: 1000, source: "claude", type: "user_said",
      payload: { sessionId: "s" }, subjects: [],
    };
    // id is undefined — should throw rather than silently elide
    expect(() => onEventInserted(db, event)).toThrow(/no id/);
  });

  it("backdated event into done atom does NOT extend it (lookup filters state='pending')", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    // First event creates pending atom
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, { id: id1, ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" }, subjects: [] });

    // Manually mark the atom done (simulates having narrated already)
    db.prepare(`UPDATE legos SET state='done' WHERE grain='atom' AND scope_key='claude|s1'`).run();

    // Backdated event arrives in the same window — pending-only lookup misses
    // the done atom and creates a NEW one. (Re-narration of the done atom
    // would happen via a separate cascade-dirty path if needed.)
    const id2 = insertRawEvent(db, { ts: t0 + 60, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, { id: id2, ts: t0 + 60, source: "claude", type: "agent_said", payload: { sessionId: "s1" }, subjects: [] });

    const atoms = db.prepare(`SELECT state FROM legos WHERE grain='atom' AND scope_key='claude|s1' ORDER BY start_ts`).all() as Array<{state:string}>;
    expect(atoms.length).toBe(2);  // Old (done) + new (pending)
    expect(atoms[0]!.state).toBe("done");
    expect(atoms[1]!.state).toBe("pending");
  });

  it("extends existing pending atom in same scope (non-fresh-start event types)", () => {
    // Use agent_said instead of user_said — user_said is a freshStartType for
    // claude (splits atoms on user→agent turn boundaries per atom-rules.ts).
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "sess-1" } });
    onEventInserted(db, {
      id: id1, ts: t0, source: "claude", type: "agent_said",
      payload: { sessionId: "sess-1" }, subjects: [],
    });

    const t1 = t0 + 300;
    const id2 = insertRawEvent(db, { ts: t1, source: "claude", type: "agent_said", payload: { sessionId: "sess-1" } });
    onEventInserted(db, {
      id: id2, ts: t1, source: "claude", type: "agent_said",
      payload: { sessionId: "sess-1" }, subjects: [],
    });

    // Only one atom exists for this scope, and its end_ts extended
    const atoms = db.prepare(`SELECT coord, end_ts, stats FROM legos WHERE grain='atom' AND scope_key='claude|sess-1'`).all() as Array<{coord:string;end_ts:number;stats:string}>;
    expect(atoms.length).toBe(1);
    expect(atoms[0]!.end_ts).toBe(t1);
    expect(JSON.parse(atoms[0]!.stats).event_ids).toEqual([id1, id2]);
  });

  it("creates new atom when scope differs", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "sess-1" } });
    onEventInserted(db, {
      id: id1, ts: t0, source: "claude", type: "agent_said",
      payload: { sessionId: "sess-1" }, subjects: [],
    });

    const id2 = insertRawEvent(db, { ts: t0 + 1, source: "claude", type: "agent_said", payload: { sessionId: "sess-2" } });
    onEventInserted(db, {
      id: id2, ts: t0 + 1, source: "claude", type: "agent_said",
      payload: { sessionId: "sess-2" }, subjects: [],
    });

    const atoms = db.prepare(`SELECT scope_key FROM legos WHERE grain='atom'`).all() as Array<{scope_key:string}>;
    expect(atoms.length).toBe(2);
    expect(atoms.map((a) => a.scope_key).sort()).toEqual(["claude|sess-1", "claude|sess-2"]);
  });

  it("freshStartType splits atoms (claude user_said starts new atom)", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    // agent_said × 2 (merge), then user_said (split), then agent_said (new atom)
    const events = [
      { offset: 0,   type: "agent_said" },
      { offset: 60,  type: "agent_said" },
      { offset: 120, type: "user_said" },   // splits — new atom starts
      { offset: 180, type: "agent_said" },  // joins the user_said atom
    ];
    for (const e of events) {
      const id = insertRawEvent(db, { ts: t0 + e.offset, source: "claude", type: e.type, payload: { sessionId: "sess-1" } });
      onEventInserted(db, {
        id, ts: t0 + e.offset, source: "claude", type: e.type,
        payload: { sessionId: "sess-1" }, subjects: [],
      });
    }
    const atoms = db.prepare(`SELECT coord, json_extract(stats,'$.event_ids') AS ids FROM legos WHERE grain='atom' AND scope_key='claude|sess-1' ORDER BY start_ts`).all() as Array<{coord:string;ids:string}>;
    expect(atoms.length).toBe(2);
    // First atom has 2 events (agent, agent); second has 2 (user, agent)
    expect(JSON.parse(atoms[0]!.ids).length).toBe(2);
    expect(JSON.parse(atoms[1]!.ids).length).toBe(2);
  });

  it("maxEvents cap creates new atom (claude=10)", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    // 12 agent_said events in same scope. With maxEvents=10, should produce 2 atoms.
    for (let i = 0; i < 12; i++) {
      const id = insertRawEvent(db, { ts: t0 + i, source: "claude", type: "agent_said", payload: { sessionId: "sess-1" } });
      onEventInserted(db, {
        id, ts: t0 + i, source: "claude", type: "agent_said",
        payload: { sessionId: "sess-1" }, subjects: [],
      });
    }
    const atoms = db.prepare(`SELECT json_extract(stats,'$.event_ids') AS ids FROM legos WHERE grain='atom' AND scope_key='claude|sess-1' ORDER BY start_ts`).all() as Array<{ids:string}>;
    expect(atoms.length).toBe(2);
    expect(JSON.parse(atoms[0]!.ids).length).toBe(10);  // capped
    expect(JSON.parse(atoms[1]!.ids).length).toBe(2);   // overflow
  });

  it("atomic-kind source (git) creates new atom per event (no merging)", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id1 = insertRawEvent(db, { ts: t0, source: "git", type: "commit", payload: {} });
    onEventInserted(db, {
      id: id1, ts: t0, source: "git", type: "commit", payload: {}, subjects: [],
    });
    const id2 = insertRawEvent(db, { ts: t0 + 60, source: "git", type: "commit", payload: {} });
    onEventInserted(db, {
      id: id2, ts: t0 + 60, source: "git", type: "commit", payload: {}, subjects: [],
    });

    const atoms = db.prepare(`SELECT coord FROM legos WHERE grain='atom'`).all() as Array<{coord:string}>;
    expect(atoms.length).toBe(2);  // No merging for atomic kind
  });

  it("does NOT dirty a done day on event arrival — re-dirties when the new atom completes", () => {
    // V7 cascade model: event ARRIVAL only ensures placeholders, it does NOT
    // dirty the day. A done day re-narrates when a child ATOM COMPLETES, via
    // propagateUpward → markContainerDirty. (Was: arrival immediately dirtied.)
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 10, 0, 0) / 1000);
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "user_said", payload: { sessionId: "s1" } });
    onEventInserted(db, {
      id: id1, ts: t0, source: "claude", type: "user_said",
      payload: { sessionId: "s1" }, subjects: [],
    });
    // Manually mark day done
    persistNarration(db, { coord: "D-2026-05-15", content: "c", summary: "s" });

    // New event arrives in the same day (different session → its own atom).
    const t1 = t0 + 3600;
    const id2 = insertRawEvent(db, { ts: t1, source: "claude", type: "user_said", payload: { sessionId: "s2" } });
    onEventInserted(db, {
      id: id2, ts: t1, source: "claude", type: "user_said",
      payload: { sessionId: "s2" }, subjects: [],
    });

    // Arrival alone does NOT dirty the done day.
    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("done");

    // Complete the new atom → propagateUpward re-dirties the day.
    const newAtom = db.prepare(`SELECT * FROM legos WHERE grain='atom' AND start_ts = ?`).get(t1) as {
      coord: string; grain: "atom"; start_ts: number; end_ts: number; parent_coord: string | null;
    };
    persistNarration(db, { coord: newAtom.coord, content: "c2", summary: "s2" });
    propagateUpward(db, newAtom);

    expect(getLegoByCoord(db, "D-2026-05-15")?.state).toBe("dirty");
  });

  it("handles atom coord collision via disambiguator", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 30, 32) / 1000);
    // Two different scopes (sess-1, sess-2) at exactly the same second
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "user_said", payload: { sessionId: "sess-1" } });
    onEventInserted(db, {
      id: id1, ts: t0, source: "claude", type: "user_said",
      payload: { sessionId: "sess-1" }, subjects: [],
    });
    const id2 = insertRawEvent(db, { ts: t0, source: "claude", type: "user_said", payload: { sessionId: "sess-2" } });
    onEventInserted(db, {
      id: id2, ts: t0, source: "claude", type: "user_said",
      payload: { sessionId: "sess-2" }, subjects: [],
    });

    const atoms = db.prepare(`SELECT coord FROM legos WHERE grain='atom' ORDER BY coord`).all() as Array<{coord:string}>;
    expect(atoms.length).toBe(2);
    expect(atoms[0]!.coord).toBe("A-2026-05-15T17:30:32");
    expect(atoms[1]!.coord).toBe("A-2026-05-15T17:30:32~2");
  });

  it("returns null atom-coord-effect for unknown source (no atom rule)", () => {
    // 'unknown_source' is not in ATOM_RULES
    const id = insertRawEvent(db, { ts: 1000, source: "unknown_source", type: "x", payload: {} });
    const event: Event = {
      id, ts: 1000, source: "unknown_source", type: "x", payload: {}, subjects: [],
    };
    const affected = onEventInserted(db, event);
    // No atom coord in affected list (day/week still created — V7 has no tick)
    expect(affected.some((c) => c.startsWith("A-"))).toBe(false);
    expect(affected.some((c) => c.startsWith("D-"))).toBe(true);
  });
});

describe("ensurePendingAtomForEvent — rehydrate idempotency (task #25 fix)", () => {
  // 2026-05-26 fix: rehydrate was creating ~520 duplicate pending atoms when
  // re-walking events that were already covered by done atoms. The pending-only
  // scope lookup didn't see done atoms. Fix: pre-check by event.id across
  // ALL atom states. event.id is globally unique so no scope filter needed.

  function makeEvent(id: number, ts: number, type: string = "agent_said"): Event {
    return { id, ts, source: "claude", type, payload: { sessionId: "s1" }, subjects: [] };
  }

  it("first insert of a new event creates an atom", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, makeEvent(id, t0));
    const atomCount = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;
    expect(atomCount).toBe(1);
  });

  it("re-inserting the SAME event.id returns existing atom coord — no duplicate", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, makeEvent(id, t0));
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;
    expect(before).toBe(1);

    // Replay the same event (simulates rehydrate walking the same raw_event)
    onEventInserted(db, makeEvent(id, t0));
    const after = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;
    expect(after).toBe(1);  // Still 1 — no duplicate
  });

  it("re-inserting an event whose atom is now 'done' returns done atom — no duplicate", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, makeEvent(id, t0));
    // Mark the atom done (simulates "narrated and persisted")
    db.prepare(`UPDATE legos SET state='done' WHERE grain='atom'`).run();
    const beforeState = (db.prepare(`SELECT state FROM legos WHERE grain='atom'`).get() as { state: string }).state;
    expect(beforeState).toBe("done");

    // Replay — must NOT create a duplicate pending atom (the bug we're fixing)
    onEventInserted(db, makeEvent(id, t0));
    const atoms = db.prepare(`SELECT state FROM legos WHERE grain='atom'`).all() as Array<{ state: string }>;
    expect(atoms.length).toBe(1);
    expect(atoms[0]!.state).toBe("done");  // unchanged
  });

  it("new event with different id creates a new atom even when other atoms exist", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    const id1 = insertRawEvent(db, { ts: t0, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, makeEvent(id1, t0));
    db.prepare(`UPDATE legos SET state='done' WHERE grain='atom'`).run();

    // Truly new event — different id. Should create a fresh atom (because
    // existing atom is done, can't extend, and new id isn't in any event_ids).
    const id2 = insertRawEvent(db, { ts: t0 + 60, source: "claude", type: "agent_said", payload: { sessionId: "s1" } });
    onEventInserted(db, makeEvent(id2, t0 + 60));
    const atoms = db.prepare(`SELECT state FROM legos WHERE grain='atom' ORDER BY start_ts`).all() as Array<{ state: string }>;
    expect(atoms.length).toBe(2);
    expect(atoms[0]!.state).toBe("done");     // original
    expect(atoms[1]!.state).toBe("pending");  // new one for new event
  });
});

