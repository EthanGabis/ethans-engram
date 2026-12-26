// If CLI defaults change in scripts/replay.ts, BOTH branches of this test
// must still pass. The sufficient-budget case verifies the new defaults are
// adequate for typical fixture sizes; the insufficient-budget case verifies
// the budget cap and skip-log path still work as a safety mechanism.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { openDb, insertEvent, getLego } from "../../src/db/index";
import { replay, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
import { tickStart, TICK_SEC } from "../../src/grouper/tick";
import { dayCoord } from "../../src/grouper/day";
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

// Tuesday 2026-04-14 ~06:00 UTC — far enough from midnight that 4 sessions
// (~3h spread) fit cleanly inside one local-day window.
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

// Build a deterministic 3 day × 4 session × 2 tick fixture. Each session
// spans two adjacent 15-min tick windows with ≥3 events each (≥2 atoms after
// the singleton rule, so ticks go through LLM narration). Sessions are
// separated by INACTIVITY_SEC so they close. Days are separated by 86400s so
// each event lands in a distinct local-day. Total: 3 × 4 × 2 × 3 = 72 events
// across 3 days.
function buildFixture(): { events: Event[]; dayAnchors: number[] } {
  const events: Event[] = [];
  const dayAnchors: number[] = [];
  let uuid = 0;

  for (let d = 0; d < 3; d++) {
    const dayBase = tickStart(BASE_TS + d * 86400);
    dayAnchors.push(dayBase);

    for (let s = 0; s < 4; s++) {
      // Session start: each session begins after enough idle time to close
      // the previous one. Two ticks per session = 30 min, plus INACTIVITY_SEC
      // gap = ~45 min per session slot. 4 sessions × 45 min = 3h, well
      // within one local day.
      const sessionStart = dayBase + s * (2 * TICK_SEC + INACTIVITY_SEC + 60);

      for (let t = 0; t < 2; t++) {
        const tickBase = tickStart(sessionStart + t * TICK_SEC);
        for (let i = 0; i < 3; i++) {
          events.push(claudeEvent(tickBase + 10 + i, `m-${d}-${s}-${t}-${i}`, `u-${uuid++}`));
        }
      }
    }
  }

  return { events, dayAnchors };
}

// ---------------------------------------------------------------------------
// Sufficient-budget case
//
// New CLI defaults (maxDayNarrations=500, maxWeekNarrations=100) must drain
// the dirty backlog cleanly on a typical multi-day fixture. The reactive
// design re-narrates a day every time a child session closes, so 3 days × 4
// sessions ≈ 12 day re-narrations are needed — but the cap is 500, far above
// what's required.
// ---------------------------------------------------------------------------

describe("budget sufficiency: CLI defaults drain a typical fixture", () => {
  it("dirty_backlog_remaining is 0 and each of 3 days narrated at least once", async () => {
    const db = makeDb();
    const { events, dayAnchors } = buildFixture();
    for (const e of events) insertEvent(db, e);

    const lastEventTs = events[events.length - 1]!.ts;
    const until = lastEventTs + TICK_SEC + INACTIVITY_SEC + 60;

    const callLog: CallLog = { calls: [] };
    const result = await replay(db, {
      until,
      events,
      fromDb: true,
      narrate: recordingNarrate(callLog),
      log: () => {
        /* silent */
      },
      maxDayNarrations: 500,
      maxWeekNarrations: 100,
      maxSessionRollups: 500,
    });

    expect(result.dirty_backlog_remaining).toBe(0);

    for (const anchor of dayAnchors) {
      const dc = dayCoord(anchor);
      const dayCalls = callLog.calls.filter((c) => c.grain === "day" && c.coord === dc);
      expect(dayCalls.length).toBeGreaterThanOrEqual(1);

      const lego = getLego(db, dc);
      expect(lego).toBeDefined();
      expect(lego?.state).toBe("done");
    }
  });
});

// ---------------------------------------------------------------------------
// Insufficient-budget case
//
// Same fixture, but maxDayNarrations=2 — far below what reactive narration
// needs. Cap MUST still trip (skip-log emits, dirty rows stay dirty). This
// is the safety-mechanism regression test: if the cap or its log is silently
// bypassed, this branch starts failing even though the sufficient-budget
// case looks healthy.
// ---------------------------------------------------------------------------

describe("budget sufficiency: insufficient budget still trips the cap", () => {
  it("dirty_backlog_remaining > 0 and at least one '(skipped' log line emitted", async () => {
    const db = makeDb();
    const { events } = buildFixture();
    for (const e of events) insertEvent(db, e);

    const lastEventTs = events[events.length - 1]!.ts;
    const until = lastEventTs + TICK_SEC + INACTIVITY_SEC + 60;

    const logs: string[] = [];
    const captureLog = (msg: string) => {
      logs.push(msg);
    };

    const callLog: CallLog = { calls: [] };
    const result = await replay(db, {
      until,
      events,
      fromDb: true,
      narrate: recordingNarrate(callLog),
      log: captureLog,
      maxDayNarrations: 2,
      maxWeekNarrations: 100,
      maxSessionRollups: 500,
    });

    expect(result.dirty_backlog_remaining).toBeGreaterThan(0);
    expect(logs.some((l) => l.includes("(skipped"))).toBe(true);
  });
});
