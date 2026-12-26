// Reactive-narration tests for src/replay/service.ts.
//
// Phase 4A removes the settledOnly gate and the narratedWeeks dedup so
// narration becomes dirty-driven, not period-closure-driven. These tests
// lock in the new behavior:
//   1. Today's day narrates without waiting for midnight + INACTIVITY.
//   2. Within one replay() call, a day re-narrates each time a new child
//      session closes inside it.
//   3. Within one replay() call, a week re-narrates each time a new child
//      day closes inside it (the narratedWeeks purge).
//   4. processedTicks still dedups ticks intra-walk (efficiency cache).
//   5. Regression: a realistic multi-day seed ends with all legos narrated.
//
// All LLM calls are stubbed via ReplayOptions.narrate — no network.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { openDb, insertEvent, getLego, upsertLego } from "../../src/db/index";
import { replay, replayDirtyOnly, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
import { closeStaleWindows } from "../../src/db/close-helpers";
import { tickStart, TICK_SEC } from "../../src/grouper/tick";
import { dayCoord } from "../../src/grouper/day";
import { weekCoord } from "../../src/grouper/week";
import { INACTIVITY_SEC } from "../../src/grouper/session";

// These tests cover the legacy window-based replay path, which the daemon still
// supports with ENGRAM_ORCHESTRATOR=0. The orchestrator is the default elsewhere.
let savedOrchestrator: string | undefined;
beforeAll(() => {
  savedOrchestrator = process.env.ENGRAM_ORCHESTRATOR;
  process.env.ENGRAM_ORCHESTRATOR = "0";
});
afterAll(() => {
  if (savedOrchestrator === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
  else process.env.ENGRAM_ORCHESTRATOR = savedOrchestrator;
});

import type { Event } from "../../src/types";

// Tuesday 2026-04-14 ~06:00 UTC — far enough from midnight + day boundary
// to seed multi-session days cleanly. All tests are deterministic (sim clock).
const BASE_TS = 1_776_240_000;

function makeDb() {
  return openDb(":memory:");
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

interface CallLog {
  calls: Array<{ grain: string; coord: string }>;
}

function recordingNarrate(log: CallLog): NarrateFn {
  return async (req): Promise<NarrateResponse> => {
    log.calls.push({ grain: req.grain, coord: req.coord });
    return {
      summary: `stub-${req.grain}-${req.coord}`,
      content: `stub content for ${req.coord}`,
      ok: true,
      raw: "",
      elapsedMs: 1,
    };
  };
}

function noop() {
  /* swallow logs */
}

// Reactive daemon tick shape. Mirrors scripts/daemon.ts defaultReplay: close
// stale windows (flips 'empty' tick/session rows whose windows have elapsed
// to 'dirty'), then narrate only legos already marked dirty. Separate from
// the full replay() walk used during catchup.
async function daemonTick(db: ReturnType<typeof makeDb>, now: number, narrate: NarrateFn) {
  closeStaleWindows(db, now);
  return replayDirtyOnly(
    db,
    narrate,
    { maxAtomNarrations: 0, maxSessionRollups: 20, maxDayNarrations: 20, maxWeekNarrations: 20 },
    noop,
  );
}

// ---------------------------------------------------------------------------
// Test 1 — one event batch, one dirty pass, one narrated day
// ---------------------------------------------------------------------------

describe("reactive narration: insert marks the day dirty, then the dirty pass runs", () => {
  it("a new event marks its day dirty, and the dirty pass narrates that day", async () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);

    const events: Event[] = [
      claudeEvent(t0 + 10, "a", "u1"),
      claudeEvent(t0 + 20, "b", "u2"),
      claudeEvent(t0 + 30, "c", "u3"),
      claudeEvent(t0 + 40, "d", "u4"),
    ];
    for (const e of events) insertEvent(db, e);

    // insertEvent marks the containing day dirty; no other step is needed.
    expect(getLego(db, dayCoord(t0))?.state).toBe("dirty");
    closeStaleWindows(db, t0 + TICK_SEC + INACTIVITY_SEC + 60);

    // Now run the dirty narration pass — day should reach state='done' with
    // non-empty content/summary. Uses replayDirtyOnly directly (no sim walk).
    const log: CallLog = { calls: [] };
    await replayDirtyOnly(
      db,
      recordingNarrate(log),
      { maxAtomNarrations: 0, maxSessionRollups: 20, maxDayNarrations: 20, maxWeekNarrations: 20 },
      noop,
    );

    const dayC = dayCoord(t0);
    const dayLego = getLego(db, dayC);
    expect(dayLego).toBeDefined();
    expect(dayLego?.content?.length ?? 0).toBeGreaterThan(0);
    expect(dayLego?.summary?.length ?? 0).toBeGreaterThan(0);
    expect(dayLego?.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Test 2 — day re-narrates across two daemon ticks (session closures)
//
// Pre-rewrite: one replay() call walked the sim-clock across both session
// closures and re-narrated the day twice. Post-rewrite: each "cycle" is a
// daemon tick (closeStaleWindows + replayDirtyOnly). Session 2 closing is
// a SEPARATE tick from session 1 — so the re-narration spans two cycles.
// The invariant is the same: day narrates ≥ 2x as sessions close under it.
// ---------------------------------------------------------------------------

describe("reactive narration: day re-narrates across session closures", () => {
  it("day narrates at least twice across two daemon ticks as sessions close", async () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);

    const s1Start = t0;
    const s2Start = t0 + INACTIVITY_SEC + 2 * TICK_SEC;
    const session1Events: Event[] = [
      claudeEvent(s1Start + 10, "a", "u1"),
      claudeEvent(s1Start + 20, "b", "u2"),
      claudeEvent(s1Start + 30, "c", "u3"),
      claudeEvent(s1Start + 40, "d", "u4"),
    ];
    const session2Events: Event[] = [
      claudeEvent(s2Start + 10, "e", "u5"),
      claudeEvent(s2Start + 20, "f", "u6"),
      claudeEvent(s2Start + 30, "g", "u7"),
      claudeEvent(s2Start + 40, "h", "u8"),
    ];

    const dayC = dayCoord(t0);
    const log: CallLog = { calls: [] };
    const narrate = recordingNarrate(log);

    // Cycle 1: insert session 1's events, advance past its inactivity, tick.
    for (const e of session1Events) insertEvent(db, e);
    await daemonTick(db, s1Start + TICK_SEC + INACTIVITY_SEC + 60, narrate);

    // Cycle 2: insert session 2's events, advance past its inactivity, tick.
    // The day should re-dirty (cascade from session 2 narrating) and
    // re-narrate in this cycle.
    for (const e of session2Events) insertEvent(db, e);
    await daemonTick(db, s2Start + TICK_SEC + INACTIVITY_SEC + 60, narrate);

    const dayCalls = log.calls.filter((c) => c.grain === "day" && c.coord === dayC);
    expect(dayCalls.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Test 3 — week re-narrates across daemon ticks as days close
//
// Pre-rewrite: one replay() call walked both day closures and re-narrated
// the week twice. Post-rewrite: each day-close happens on its own daemon
// tick; the week re-dirties via propagateDirtyFromNarration each time its
// child day narrates. Invariant: week narrates ≥ 2x across the cycles.
// ---------------------------------------------------------------------------

describe("reactive narration: week re-narrates across day closures", () => {
  it("week narrates at least twice as days close in successive daemon ticks", async () => {
    const db = makeDb();

    const t0 = tickStart(BASE_TS);
    const dayA = t0;
    const dayB = t0 + 86400;

    const dayAEvents: Event[] = [
      claudeEvent(dayA + 10, "a", "u1"),
      claudeEvent(dayA + 20, "b", "u2"),
      claudeEvent(dayA + 30, "c", "u3"),
      claudeEvent(dayA + 40, "d", "u4"),
    ];
    const dayBEvents: Event[] = [
      claudeEvent(dayB + 10, "e", "u5"),
      claudeEvent(dayB + 20, "f", "u6"),
      claudeEvent(dayB + 30, "g", "u7"),
      claudeEvent(dayB + 40, "h", "u8"),
    ];

    // Sanity: both days in the same week.
    const wA = weekCoord(dayA);
    expect(weekCoord(dayB)).toBe(wA);

    const log: CallLog = { calls: [] };
    const narrate = recordingNarrate(log);

    // Cycle 1: dayA's session closes; day narrates; week dirties via cascade;
    // week narrates.
    for (const e of dayAEvents) insertEvent(db, e);
    await daemonTick(db, dayA + TICK_SEC + INACTIVITY_SEC + 60, narrate);

    // Cycle 2: dayB's session closes; dayB narrates; week dirties again;
    // week re-narrates.
    for (const e of dayBEvents) insertEvent(db, e);
    await daemonTick(db, dayB + TICK_SEC + INACTIVITY_SEC + 60, narrate);

    const weekCalls = log.calls.filter((c) => c.grain === "week" && c.coord === wA);
    expect(weekCalls.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Test 4 — processedSessions still dedups sessions intra-walk (efficiency cache)
//
// Post-tick removal: sessions form from atom legos directly. We seed:
//   - raw events so the replay() forward walk has something to simulate
//   - atom legos (2+ per session window) so the session pass has children to narrate
// Two atoms per window → passes the singleton rule → session narrates.
// ---------------------------------------------------------------------------

describe("reactive narration: processedSessions efficiency cache preserved", () => {
  it("narrates each session exactly once across a long walk", async () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);

    // 3 session windows (separated by INACTIVITY_SEC so they close), each with a
    // driver raw event + 2 done atom legos.
    const events: Event[] = [];
    for (let i = 0; i < 3; i++) {
      const sessionBase = t0 + i * (TICK_SEC + INACTIVITY_SEC + 60);
      // One raw event per session to drive the sim walk.
      events.push(claudeEvent(sessionBase + 5, `driver-${i}`, `d-${i}`));
      // Two done atom legos per session window → passes singleton rule.
      for (let a = 0; a < 2; a++) {
        upsertLego(db, {
          coord: `A-sess${i}-atom${a}`,
          grain: "atom",
          start_ts: sessionBase + 10 + a * 30,
          end_ts: sessionBase + 40 + a * 30,
          state: "done",
          stats: {},
          subjects: [],
          timeline: "",
          content: `atom ${a} content in session ${i}`,
          summary: `atom ${a} summary`,
        });
      }
    }
    for (const e of events) insertEvent(db, e);

    // Walk far enough that the main loop iterates many times (LOOP_TICK_SEC
    // = 300s, so many iterations over the window).
    const until = events[events.length - 1]!.ts + TICK_SEC + INACTIVITY_SEC + 3 * 3600;

    const log: CallLog = { calls: [] };
    await replay(db, {
      until,
      events,
      fromDb: true,
      narrate: recordingNarrate(log),
      log: noop,
      maxDayNarrations: 20,
      maxWeekNarrations: 20,
      maxSessionRollups: 20,
    });

    const sessionCalls = log.calls.filter((c) => c.grain === "session");
    const byCoord = new Map<string, number>();
    for (const c of sessionCalls) {
      byCoord.set(c.coord, (byCoord.get(c.coord) ?? 0) + 1);
    }
    // Each session narrated exactly once despite the long walk.
    for (const [, count] of byCoord) {
      expect(count).toBe(1);
    }
    expect(byCoord.size).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Test 5 — regression: realistic seed, all legos end up narrated
// ---------------------------------------------------------------------------

describe("reactive narration: regression on realistic seed", () => {
  it("all legos reach state=done with non-empty content", async () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);

    // 3 sessions across 2 days, both in the same week.
    const events: Event[] = [];
    const anchors = [
      t0,
      t0 + INACTIVITY_SEC + 2 * TICK_SEC,
      t0 + 86400, // next day
    ];
    for (const anchor of anchors) {
      for (let j = 0; j < 4; j++) {
        events.push(claudeEvent(anchor + 10 + j, `msg-${anchor}-${j}`, `u-${anchor}-${j}`));
      }
    }
    for (const e of events) insertEvent(db, e);

    const lastEventTs = events[events.length - 1]!.ts;
    const until = lastEventTs + TICK_SEC + INACTIVITY_SEC + 60;

    const log: CallLog = { calls: [] };
    await replay(db, {
      until,
      events,
      fromDb: true,
      narrate: recordingNarrate(log),
      log: noop,
      maxDayNarrations: 20,
      maxWeekNarrations: 20,
      maxSessionRollups: 20,
    });

    // Enumerate the expected day/week coords from the events.
    const dayCoords = new Set(anchors.map((a) => dayCoord(a)));
    const weekCoords = new Set(anchors.map((a) => weekCoord(a)));

    for (const dc of dayCoords) {
      const lego = getLego(db, dc);
      expect(lego).toBeDefined();
      expect(lego?.state).toBe("done");
      expect(lego?.content?.length ?? 0).toBeGreaterThan(0);
    }
    for (const wc of weekCoords) {
      const lego = getLego(db, wc);
      expect(lego).toBeDefined();
      expect(lego?.state).toBe("done");
      expect(lego?.content?.length ?? 0).toBeGreaterThan(0);
    }
  });
});
