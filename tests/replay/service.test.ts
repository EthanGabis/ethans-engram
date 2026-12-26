// Service-level tests for src/replay/service.ts.
//
// All LLM calls are stubbed via the ReplayOptions.narrate override — no
// mock.module, no network. Each test builds an in-memory DB and drives
// replay() directly.

import { describe, it, expect } from "bun:test";
import { openDb, upsertLego, insertEvent } from "../../src/db/index";
import { replay, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
// Post-Phase-8: tick grain removed. Keep 15-min cadence as a bare constant
// for time-math in these fixtures (no semantic meaning anymore).
const TICK_SEC = 900;
const tickStart = (ts: number) => Math.floor(ts / TICK_SEC) * TICK_SEC;
import { isSimulated } from "../../src/clock";
import type { Event, Lego } from "../../src/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb() {
  return openDb(":memory:");
}

const BASE_TS = 1_780_000_000; // arbitrary, ~2026

function claudeEvent(ts: number, text: string, uuid: string): Event {
  return {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text, uuid },
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
  };
}

function stubNarrate(counter: { n: number }): NarrateFn {
  return async (req): Promise<NarrateResponse> => {
    counter.n += 1;
    return {
      summary: `stub-${req.grain}-${req.coord}`,
      content: `stub content for ${req.coord}`,
      ok: true,
      raw: "",
      elapsedMs: 1,
    };
  };
}

/** Seed a done or dirty lego directly — no narrator call. */
function seedLego(db: ReturnType<typeof openDb>, lego: Lego) {
  upsertLego(db, lego);
}

function noop() {
  // swallow logs so test output stays clean
}

// ---------------------------------------------------------------------------
// Test 1 — ReplayResult shape
// ---------------------------------------------------------------------------

describe("replay() ReplayResult shape", () => {
  it("returns all 6 fields with numeric values", async () => {
    const db = makeDb();
    const counter = { n: 0 };
    const tickAligned = tickStart(BASE_TS);

    // 3 events in a single tick, enough to trigger LLM path.
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "hello", "u1"),
      claudeEvent(tickAligned + 20, "world", "u2"),
      claudeEvent(tickAligned + 30, "foo bar", "u3"),
    ];
    for (const e of events) insertEvent(db, e);

    const result = await replay(db, {
      until: tickAligned + TICK_SEC + 60 * 60, // advance past tick close + session inactivity
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    expect(typeof result.events_processed).toBe("number");
    expect(typeof result.sessions_narrated).toBe("number");
    expect(typeof result.days_narrated).toBe("number");
    expect(typeof result.weeks_narrated).toBe("number");
    expect(typeof result.dirty_backlog_remaining).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// Test 2 — Dirty-first within budget (dirtyOnly mode is cleanest path).
// Also asserts timeline rebuild picks up raw_events inserted AFTER the
// prior narration — the stale persisted row.timeline is ignored and the
// new event shows up in the rebuilt timeline that gets passed to the
// narrator.
// ---------------------------------------------------------------------------

describe("replay() dirty-first budget within ceiling", () => {
  it("processes dirty legos and rebuilds timeline from atom legos", async () => {
    const db = makeDb();

    // Seed 2 dirty sessions + 3 "clean unnarrated" sessions.
    // Clean-unnarrated = empty content/summary on done legos (would be
    // selected for re-narration if the pipeline finds them). But in the
    // dirty-only path we ONLY narrate dirty ones, so we assert that 2 dirty
    // narrate, clean are left alone, and backlog is 0.
    for (let i = 0; i < 2; i++) {
      seedLego(db, {
        coord: `S-dirty-${i}`,
        grain: "session",
        start_ts: BASE_TS + i * 3600,
        end_ts: BASE_TS + (i + 1) * 3600,
        state: "dirty",
        stats: {},
        subjects: [],
        timeline: `(STALE dirty session ${i} timeline)`,
        content: "stale content",
        summary: "stale summary",
      });
    }
    for (let i = 0; i < 3; i++) {
      seedLego(db, {
        coord: `S-clean-${i}`,
        grain: "session",
        start_ts: BASE_TS + (10 + i) * 3600,
        end_ts: BASE_TS + (11 + i) * 3600,
        state: "done",
        stats: {},
        subjects: [],
        timeline: `(clean session ${i} timeline)`,
        content: "existing content",
        summary: "existing summary",
      });
    }

    // Sessions now roll up atom legos directly (no intermediate tick layer).
    // Seed an atom lego inside S-dirty-0's window so the rebuild path picks
    // it up. The atom content becomes the session's compressed timeline.
    seedLego(db, {
      coord: "A-fresh-1",
      grain: "atom",
      start_ts: BASE_TS + 10,
      end_ts: BASE_TS + 70,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "freshly arrived atom content",
      summary: "freshly arrived atom summary",
    });

    // Capture timelines the narrator sees so we can assert the rebuild.
    const seenTimelines: Record<string, string> = {};
    const capturingNarrate: NarrateFn = async (req) => {
      seenTimelines[req.coord] = req.timeline;
      return {
        summary: `stub-${req.grain}-${req.coord}`,
        content: `stub content for ${req.coord}`,
        ok: true,
        raw: "",
        elapsedMs: 1,
      };
    };

    const result = await replay(db, {
      until: BASE_TS + 100 * TICK_SEC,
      events: [],
      dirtyOnly: true,
      narrate: capturingNarrate,
      // Budget = 3 per grain (allows both dirty + would allow one clean,
      // but dirtyOnly mode skips clean entirely → we expect exactly 2).
      maxSessionRollups: 3,
      log: noop,
    });

    expect(result.sessions_narrated).toBe(2);
    expect(result.dirty_backlog_remaining).toBe(0);

    // Rebuilt timeline is compressed from atom legos, NOT raw events.
    // S-dirty-0 has an atom lego → the timeline references atom content.
    // S-dirty-1 has no atom lego → timeline is empty (no children).
    const rebuilt = seenTimelines["S-dirty-0"] ?? "";
    expect(rebuilt).toContain("freshly arrived atom");
    expect(rebuilt).not.toContain("STALE");

    // The dirty legos flipped to state=done with new stub content.
    const row0 = db.query(`SELECT state, summary, timeline FROM legos WHERE coord = ?`).get("S-dirty-0") as any;
    expect(row0.state).toBe("done");
    expect(row0.summary).toContain("stub-session");
    // Persisted timeline was refreshed too (no longer the STALE placeholder).
    expect(row0.timeline).not.toContain("STALE");
    // Clean lego stays untouched.
    const cleanRow = db.query(`SELECT state, summary FROM legos WHERE coord = ?`).get("S-clean-0") as any;
    expect(cleanRow.state).toBe("done");
    expect(cleanRow.summary).toBe("existing summary");
  });
});

// ---------------------------------------------------------------------------
// Test 3 — Budget ceiling still applies; backlog reported
// ---------------------------------------------------------------------------

describe("replay() budget ceiling with dirty backlog", () => {
  it("seeds 5 dirty sessions with budget=2 → 2 narrated, backlog = 3", async () => {
    const db = makeDb();

    for (let i = 0; i < 5; i++) {
      seedLego(db, {
        coord: `S-d${i}`,
        grain: "session",
        start_ts: BASE_TS + i * 3600,
        end_ts: BASE_TS + (i + 1) * 3600,
        state: "dirty",
        stats: {},
        subjects: [],
        timeline: `(timeline ${i})`,
        content: "stale",
        summary: "stale",
      });
    }

    const counter = { n: 0 };
    const result = await replay(db, {
      until: BASE_TS + 100 * TICK_SEC,
      events: [],
      dirtyOnly: true,
      narrate: stubNarrate(counter),
      maxSessionRollups: 2,
      log: noop,
    });

    expect(result.sessions_narrated).toBe(2);
    expect(result.dirty_backlog_remaining).toBe(3);
    expect(counter.n).toBe(2);

    // First two (ts-asc) flipped to done; remaining three stay dirty.
    const d0 = db.query(`SELECT state FROM legos WHERE coord = ?`).get("S-d0") as any;
    const d1 = db.query(`SELECT state FROM legos WHERE coord = ?`).get("S-d1") as any;
    const d2 = db.query(`SELECT state FROM legos WHERE coord = ?`).get("S-d2") as any;
    expect(d0.state).toBe("done");
    expect(d1.state).toBe("done");
    expect(d2.state).toBe("dirty");
  });
});

// ---------------------------------------------------------------------------
// Test 4 — dirtyOnly: true skips raw-event simulation entirely
// ---------------------------------------------------------------------------

describe("replay() dirtyOnly skips raw-event loop", () => {
  it("doesn't run the raw-event simulation path when dirtyOnly=true", async () => {
    // Under the 2026-04-21 always-fresh cascade design, inserting events
    // seeds a 'dirty' day lego via cascadeDirty/ensureDayDirty — so dirtyOnly
    // will narrate that day. The contract dirtyOnly enforces is "don't walk
    // the raw-event loop" (no new ticks/sessions are rolled up), not "don't
    // narrate anything." Assertions below verify that contract.
    const db = makeDb();

    const tickAligned = tickStart(BASE_TS);
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "seed 1", "x1"),
      claudeEvent(tickAligned + 20, "seed 2", "x2"),
      claudeEvent(tickAligned + 30, "seed 3", "x3"),
    ];
    for (const e of events) insertEvent(db, e);

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 10 * TICK_SEC,
      events,
      fromDb: true,
      dirtyOnly: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Raw-event loop is skipped: no events processed and no sessions
    // rolled up (the ones the loop would have produced).
    expect(result.events_processed).toBe(0);
    expect(result.sessions_narrated).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Test 5 — until boundary: events with ts > until are not processed
// ---------------------------------------------------------------------------

describe("replay() until boundary", () => {
  it("events with ts > until are NOT processed", async () => {
    const db = makeDb();

    const tickAligned = tickStart(BASE_TS);
    // Three in-range events that form one tick.
    const inRange: Event[] = [
      claudeEvent(tickAligned + 10, "a", "u1"),
      claudeEvent(tickAligned + 20, "b", "u2"),
      claudeEvent(tickAligned + 30, "c", "u3"),
    ];
    // Three events beyond `until`.
    const beyondUntil: Event[] = [
      claudeEvent(tickAligned + 10 * TICK_SEC, "future1", "f1"),
      claudeEvent(tickAligned + 10 * TICK_SEC + 10, "future2", "f2"),
      claudeEvent(tickAligned + 10 * TICK_SEC + 20, "future3", "f3"),
    ];

    const counter = { n: 0 };
    const result = await replay(db, {
      // Cap precisely after the first tick closes + a session inactivity buffer,
      // well before the "beyond" events would enter the window.
      until: tickAligned + TICK_SEC + 60 * 60,
      events: [...inRange, ...beyondUntil],
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Only the 3 in-range events should have been processed.
    expect(result.events_processed).toBe(3);
    // No future event sessions should exist.
    const futureSession = db
      .query(`SELECT coord FROM legos WHERE grain = 'session' AND start_ts >= ?`)
      .get(tickAligned + 10 * TICK_SEC) as any;
    expect(futureSession).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Test 6 — dirty-first for day/week grains (regression for coord-keyed path).
// Also asserts (a) priorText is non-empty for a dirty session that has a
// `done` predecessor + `done` parent day in the DB, and (b) the
// propagate-dirty cascade runs: when the week's seeded coord matches the
// derived weekCoord(day.start_ts), narrating the day re-dirties the week
// entry for this same replay() call — but we narrate it in this same pass
// because week is in grain order.
// ---------------------------------------------------------------------------

describe("replay() dirtyOnly across grains", () => {
  it("processes dirty sessions, days, and weeks in that grain order", async () => {
    const db = makeDb();

    // Seed a DONE predecessor session + parent day so the dirty session
    // has non-empty priorText when we rebuild (prev + parent).
    // Use BASE_TS offsets so parentCoordOf(session) → real dayCoord, and
    // getPrevLego finds the prior session by end_ts ordering.
    const dayStart = Math.floor(BASE_TS / 86400) * 86400;
    const prevSessionEnd = BASE_TS - 3600; // 1h before dirty session starts
    seedLego(db, {
      coord: "S-prev-session",
      grain: "session",
      start_ts: prevSessionEnd - 1800,
      end_ts: prevSessionEnd,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "(prev)",
      content: "prev session content",
      summary: "predecessor session narrative",
    });

    // One dirty per grain. Each grain's budget is 10 so all fit.
    seedLego(db, {
      coord: "S-grain-session",
      grain: "session",
      start_ts: BASE_TS,
      end_ts: BASE_TS + 3600,
      state: "dirty",
      stats: {},
      subjects: [],
      timeline: "(s)",
      content: "x",
      summary: "x",
    });
    seedLego(db, {
      coord: "D-2026-04-20",
      grain: "day",
      start_ts: BASE_TS,
      end_ts: BASE_TS + 86400,
      state: "dirty",
      stats: {},
      subjects: [],
      timeline: "(d)",
      content: "x",
      summary: "x",
    });
    seedLego(db, {
      coord: "W-2026-04-19",
      grain: "week",
      start_ts: BASE_TS,
      end_ts: BASE_TS + 7 * 86400,
      state: "dirty",
      stats: {},
      subjects: [],
      timeline: "(w)",
      content: "x",
      summary: "x",
    });

    const grainOrder: string[] = [];
    const seenPriorByGrain: Record<string, string> = {};
    const narrateSpy: NarrateFn = async (req) => {
      grainOrder.push(req.grain);
      seenPriorByGrain[req.grain] = req.priorText;
      return {
        summary: `stub-${req.grain}`,
        content: "c",
        ok: true,
        raw: "",
        elapsedMs: 1,
      };
    };

    const result = await replay(db, {
      until: BASE_TS + 100 * 86400,
      events: [],
      dirtyOnly: true,
      narrate: narrateSpy,
      log: noop,
    });

    expect(result.sessions_narrated).toBe(1);
    expect(result.days_narrated).toBe(1);
    expect(result.weeks_narrated).toBe(1);
    expect(result.dirty_backlog_remaining).toBe(0);
    // Narration order: session first, week last.
    expect(grainOrder).toEqual(["session", "day", "week"]);

    // priorText for session includes the predecessor session's summary
    // (composed via getPrevLego). Proves the simple prev+parent path
    // feeds real context to the narrator for non-first legos.
    expect(seenPriorByGrain["session"]).toContain("predecessor session narrative");

    // Day/week grains get empty priorText (full-walk parity).
    expect(seenPriorByGrain["day"]).toBe("");
    expect(seenPriorByGrain["week"]).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Test 7 — replay() clears simulated clock even when narrator throws
// ---------------------------------------------------------------------------

describe("replay() clearSimulatedTime finally wrap", () => {
  it("clears simulated clock even when narrator throws mid-walk", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Seed 4 events — enough to form a real tick (≥2 atoms after singleton rule).
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "a", "u1"),
      claudeEvent(tickAligned + 20, "b", "u2"),
      claudeEvent(tickAligned + 30, "c", "u3"),
      claudeEvent(tickAligned + 40, "d", "u4"),
    ];
    for (const e of events) insertEvent(db, e);

    const throwingNarrate: NarrateFn = async () => {
      throw new Error("simulated LLM failure");
    };

    // The tick narrate loop currently swallows narrator errors in a try/catch,
    // so the walk completes normally on that path. To prove the finally wrap
    // catches escaping errors, inject a throwing insertEvent hook (fromDb=false
    // drives the hook) — the throw escapes the try body uncaught.
    let threw = false;
    await expect(
      replay(db, {
        until: tickAligned + TICK_SEC + 60 * 60,
        events,
        fromDb: false,
        narrate: throwingNarrate,
        insertEvent: () => {
          threw = true;
          throw new Error("simulated insertEvent failure");
        },
        log: noop,
      }),
    ).rejects.toThrow("simulated insertEvent failure");

    expect(threw).toBe(true);
    // Clock must be cleared regardless of the thrown error.
    expect(isSimulated()).toBe(false);
  });
});
