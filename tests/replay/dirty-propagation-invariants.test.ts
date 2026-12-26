// Dirty-propagation invariants — guards for Rule 1 unification.
//
// The canonical rule: parent is marked dirty IFF narration produced new
// content. Reuse-persist (content unchanged) must NOT re-dirty the parent.
//
// Bug A (historical): day reuse-persist re-dirtied its week every walk,
//   burning the week budget before real cascades arrived.
// Bug B (this-morning-fix): session reuse-persist re-dirtied its day every
//   walk, triggering 142 wasteful day/week narrations per 5-min poll.
//
// These tests guard the shape of both bug classes, plus confirm propagation
// STILL fires for genuine fresh narrations.

import { describe, it, expect } from "bun:test";
import {
  openDb,
  insertEvent,
  getLego,
  upsertLego,
  naturalKey,
} from "../../src/db/index";
import { replay, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
import { tickStart, TICK_SEC } from "../../src/grouper/tick";
import { dayCoord, dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoord } from "../../src/grouper/week";
import { INACTIVITY_SEC } from "../../src/grouper/session";
import type { Event, Lego } from "../../src/types";

/**
 * Persist an event WITHOUT running cascadeDirty. Simulates "already-known
 * events from prior polls" — the state a replay() sees when a fresh poll
 * arrives and the session/day/week are already done. Using insertEvent()
 * directly would re-cascade dirty on the session coord, masking the exact
 * bug class these tests guard against.
 */
function seedRawEvent(db: ReturnType<typeof openDb>, event: Event) {
  const nid = naturalKey(event);
  db.query(
    `INSERT OR IGNORE INTO raw_events (ts, source, type, payload, natural_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(event.ts, event.source, event.type, JSON.stringify(event.payload), nid);
}

const BASE_TS = 1_780_000_000;

function makeDb() {
  return openDb(":memory:");
}

function gmailEvent(ts: number, msgId: string, subject: string): Event {
  return {
    ts,
    source: "gmail",
    type: "email_received",
    payload: { message_id: msgId, subject, sender: "alice@x.com" },
    subjects: [],
  };
}

function claudeEvent(ts: number, text: string, uuid: string): Event {
  return {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text, uuid },
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
  };
}

function countingNarrate(calls: Array<{ grain: string; coord: string }>): NarrateFn {
  return async (req): Promise<NarrateResponse> => {
    calls.push({ grain: String(req.grain), coord: req.coord });
    return {
      summary: `stub-${req.grain}-${req.coord}`,
      content: `stub content for ${req.coord}`,
      ok: true,
      raw: "",
      elapsedMs: 1,
    };
  };
}

function seedLego(db: ReturnType<typeof openDb>, lego: Lego) {
  upsertLego(db, lego);
}

function noop() {
  /* swallow logs */
}

describe("dirty propagation invariants", () => {
  it("canary: reuse-persist of a done session does NOT dirty its parent day through session-level propagation", async () => {
    // Bug B shape: session reuse-persist should not cause a session→day re-dirty.
    // A passive event may legitimately re-narrate the day (day has new passive
    // content), but the session itself must not trigger the cascade.
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);
    const sessionStart = tickAligned;
    const sessionEnd = tickAligned + TICK_SEC;
    const dCoord = dayCoord(sessionStart);
    const wCoord = weekCoord(sessionStart);
    const dayRange = dayCoordToTsRange(dCoord)!;

    // Seed a DONE session lego with existing content+summary.
    seedLego(db, {
      coord: `S-${sessionStart}`,
      grain: "session",
      start_ts: sessionStart,
      end_ts: sessionEnd,
      state: "done",
      stats: { event_count: 4, tick_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "(existing session timeline)",
      content: "prior session content",
      summary: "prior session summary",
    });

    // Seed DONE day + DONE week.
    seedLego(db, {
      coord: dCoord,
      grain: "day",
      start_ts: dayRange.start,
      end_ts: dayRange.end,
      state: "done",
      stats: { session_count: 1, loose_atom_count: 0 },
      subjects: [],
      timeline: "(existing day timeline)",
      content: "prior day content",
      summary: "prior day summary",
    });
    seedLego(db, {
      coord: wCoord,
      grain: "week",
      start_ts: dayRange.start - 7 * 86400,
      end_ts: dayRange.end,
      state: "done",
      stats: { day_count: 1 },
      subjects: [],
      timeline: "(existing week timeline)",
      content: "prior week content",
      summary: "prior week summary",
    });

    // Session events already persisted from prior polls — seed raw rows
    // WITHOUT running cascadeDirty, to simulate the "previously narrated, no
    // new session activity" state. Otherwise re-insertEvent would flip the
    // done session → dirty and mask the exact reuse-persist bug.
    const sessionEvents: Event[] = [
      claudeEvent(sessionStart, "one", "u1"),
      claudeEvent(sessionStart + 10, "two", "u2"),
      claudeEvent(sessionStart + 20, "three", "u3"),
      claudeEvent(sessionEnd, "four", "u4"),
    ];
    for (const e of sessionEvents) seedRawEvent(db, e);

    // ONE passive event inside the same calendar day, but later — forces the
    // day pass to enter. Pre-seed state: passive insert cascades ensureDayDirty
    // → day lego flips to dirty. This is a LEGITIMATE re-narration.
    const passive = gmailEvent(sessionEnd + INACTIVITY_SEC * 3, "m-solo", "passive");
    insertEvent(db, passive);

    const calls: Array<{ grain: string; coord: string }> = [];
    const result = await replay(db, {
      until: passive.ts + INACTIVITY_SEC + TICK_SEC * 2,
      events: [...sessionEvents, passive],
      fromDb: true,
      narrate: countingNarrate(calls),
      log: noop,
    });

    // Invariant 1: session NEVER re-narrates (still done, content unchanged).
    const sessionNarrations = calls.filter((c) => c.grain === "session");
    expect(sessionNarrations).toHaveLength(0);
    expect(result.sessions_narrated).toBe(0);

    // Invariant 2: day state ends at 'done' — whether or not the passive event
    // legitimately re-narrated it.
    const dayLegoAfter = getLego(db, dCoord);
    expect(dayLegoAfter).toBeDefined();
    expect(dayLegoAfter!.state).toBe("done");

    // Invariant 3: week-narrations follow day-narrations. If day re-narrated
    // (because the passive event legitimately changed the day), the week may
    // re-narrate once via propagation. But the count is capped: at most ONE
    // day narration, at most ONE week narration.
    expect(result.days_narrated).toBeLessThanOrEqual(1);
    expect(result.weeks_narrated).toBeLessThanOrEqual(1);

    // Invariant 4: the critical Bug B guard — no session-driven cascade of
    // redundant day/week narrations. The grand total across day+week stays <= 2.
    expect(result.days_narrated + result.weeks_narrated).toBeLessThanOrEqual(2);

    // Invariant 5: week state ends at 'done'.
    const weekLegoAfter = getLego(db, wCoord);
    expect(weekLegoAfter).toBeDefined();
    expect(weekLegoAfter!.state).toBe("done");
  });

  it("fresh dirty session narrates → day gets dirtied via propagation → day narrates → week narrates", async () => {
    // Positive invariant: propagation fires when content genuinely changes.
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Events spanning 2 tick windows — produces 2 ticks → session forms
    // (singleton rule: sessions with <2 children stay loose for day grain).
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "one", "u1"),
      claudeEvent(tickAligned + 20, "two", "u2"),
      claudeEvent(tickAligned + TICK_SEC + 10, "three", "u3"),
      claudeEvent(tickAligned + TICK_SEC + 20, "four", "u4"),
    ];
    for (const e of events) insertEvent(db, e);

    // V7 cadence: sessions narrate from done atom children, not tick children.
    // Test events lack `id` so the atom pass inside replay() won't create
    // atoms for them. Pre-seed 2 done atoms inside the session window so the
    // session pass finds qualified children and proceeds to narrate.
    // (singleton rule: sessions with <2 children stay loose — need >= 2).
    const sessionStart = tickAligned;
    seedLego(db, {
      coord: `A-${sessionStart}`,
      grain: "atom",
      start_ts: sessionStart,
      end_ts: sessionStart + 60,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 1",
      summary: "stub atom summary 1",
    });
    seedLego(db, {
      coord: `A-${sessionStart + 60}`,
      grain: "atom",
      start_ts: sessionStart + 60,
      end_ts: sessionStart + 120,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 2",
      summary: "stub atom summary 2",
    });

    const calls: Array<{ grain: string; coord: string }> = [];
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + 2 * TICK_SEC,
      events,
      fromDb: true,
      narrate: countingNarrate(calls),
      log: noop,
    });

    // Full chain fired: atom (pre-seeded) → session → day → week.
    expect(result.sessions_narrated).toBeGreaterThan(0);
    expect(result.days_narrated).toBeGreaterThan(0);
    expect(result.weeks_narrated).toBeGreaterThan(0);

    const dCoord = dayCoord(tickAligned + 10);
    const wCoord = weekCoord(tickAligned + 10);
    expect(getLego(db, dCoord)!.state).toBe("done");
    expect(getLego(db, wCoord)!.state).toBe("done");
  });

  it("reuse-persist of a done day does NOT dirty its week (Bug A shape)", async () => {
    // Bug A shape: day reuse-persist should not re-dirty the week. A replay
    // with zero cascade triggers must produce zero week re-narrations.
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);
    const sessionStart = tickAligned;
    const sessionEnd = tickAligned + TICK_SEC;
    const dCoord = dayCoord(sessionStart);
    const wCoord = weekCoord(sessionStart);
    const dayRange = dayCoordToTsRange(dCoord)!;

    // Seed a DONE session + DONE day (no passive events, no further triggers).
    seedLego(db, {
      coord: `S-${sessionStart}`,
      grain: "session",
      start_ts: sessionStart,
      end_ts: sessionEnd,
      state: "done",
      stats: { event_count: 4, tick_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "(existing session timeline)",
      content: "prior session content",
      summary: "prior session summary",
    });
    seedLego(db, {
      coord: dCoord,
      grain: "day",
      start_ts: dayRange.start,
      end_ts: dayRange.end,
      state: "done",
      stats: { session_count: 1, loose_atom_count: 0 },
      subjects: [],
      timeline: "(existing day timeline)",
      content: "prior day content",
      summary: "prior day summary",
    });
    seedLego(db, {
      coord: wCoord,
      grain: "week",
      start_ts: dayRange.start - 7 * 86400,
      end_ts: dayRange.end,
      state: "done",
      stats: { day_count: 1 },
      subjects: [],
      timeline: "(existing week timeline)",
      content: "prior week content",
      summary: "prior week summary",
    });

    // Seed session events from "prior polls" — no cascadeDirty side effect.
    const events: Event[] = [
      claudeEvent(sessionStart, "one", "u1"),
      claudeEvent(sessionStart + 10, "two", "u2"),
      claudeEvent(sessionStart + 20, "three", "u3"),
      claudeEvent(sessionStart + 30, "four", "u4"),
    ];
    for (const e of events) seedRawEvent(db, e);

    const calls: Array<{ grain: string; coord: string }> = [];
    const result = await replay(db, {
      until: sessionStart + 3 * INACTIVITY_SEC + TICK_SEC,
      events,
      fromDb: true,
      narrate: countingNarrate(calls),
      log: noop,
    });

    // No re-narrations: everything was already done and nothing genuinely changed.
    expect(result.sessions_narrated).toBe(0);
    expect(result.days_narrated).toBe(0);
    expect(result.weeks_narrated).toBe(0);
    expect(calls.filter((c) => c.grain === "week")).toHaveLength(0);

    // Week stayed clean.
    expect(getLego(db, wCoord)!.state).toBe("done");
  });
});
