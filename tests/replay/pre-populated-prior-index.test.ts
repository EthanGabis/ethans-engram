// Regression test for the walk-order fix in src/replay/service.ts.
//
// Setup: two already-'done' session legos on day D, plus a 'dirty' day lego
// for D with a stale "0 sessions · passive events only" content. No new raw
// events. Replay should pick the dirty day, hydrate priorIndex from the DB's
// done sessions up front, narrate the day with BOTH session summaries in the
// rollup timeline, and leave the sessions alone (no re-narration).
//
// Before the fix: priorIndex was populated only during THIS walk, so a dirty
// day that fired at an early sim-tick saw 0 sessions and wrote a stale
// narrative. After: priorIndex is hydrated from done legos at replay start.

import { describe, it, expect } from "bun:test";
import { openDb, upsertLego, getLego, insertEvent } from "../../src/db";
import {
  replay,
  type NarrateFn,
  type NarrateRequest,
  type NarrateResponse,
} from "../../src/replay/service";
import { dayCoordToTsRange } from "../../src/grouper/day";
import type { Event, Lego } from "../../src/types";

const DAY_COORD = "D-2026-04-14";
const STALE_CONTENT = "stale day content: 0 sessions, passive events only";

function makeDb() {
  return openDb(":memory:");
}

function seedSessionLego(db: any, id: string, start_ts: number, summary: string, content: string): Lego {
  const lego: Lego = {
    coord: `S-${id}`,
    grain: "session",
    start_ts,
    end_ts: start_ts + 3600,
    state: "done",
    stats: {},
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
    timeline: "",
    content,
    summary,
  };
  upsertLego(db, lego);
  return lego;
}

function seedDirtyDay(db: any, coord: string): Lego {
  const range = dayCoordToTsRange(coord)!;
  const lego: Lego = {
    coord,
    grain: "day",
    start_ts: range.start,
    end_ts: range.end,
    state: "dirty",
    stats: {},
    subjects: [],
    timeline: "",
    content: STALE_CONTENT,
    summary: "stale summary",
  };
  upsertLego(db, lego);
  return lego;
}

interface CapturedCall {
  grain: string;
  coord: string;
  priorText: string;
  timeline: string;
}

function recordingNarrate(out: CapturedCall[]): NarrateFn {
  return async (req: NarrateRequest): Promise<NarrateResponse> => {
    out.push({
      grain: req.grain,
      coord: req.coord,
      priorText: req.priorText,
      timeline: req.timeline,
    });
    return {
      summary: `fresh ${req.grain} narration for ${req.coord}`,
      content: `fresh content for ${req.coord}`,
      ok: true,
      raw: "",
      elapsedMs: 1,
    };
  };
}

function noop() {
  /* swallow logs */
}

describe("replay hydrates priorIndex from DB done legos before day pass", () => {
  it("dirty day narrates with rollup of already-done sessions (walk-order fix)", async () => {
    const db = makeDb();
    const range = dayCoordToTsRange(DAY_COORD)!;
    const dayStart = range.start;

    // Two sessions on day D, already narrated (state=done).
    seedSessionLego(db, "sess-a", dayStart + 3600, "SESS-A-SUMMARY", "session A content");
    seedSessionLego(db, "sess-b", dayStart + 7200, "SESS-B-SUMMARY", "session B content");

    // Day D is dirty with stale content, sitting in the DB.
    seedDirtyDay(db, DAY_COORD);

    // A single passive (gmail) event on this day, persisted. This gives
    // replay() a non-empty event stream so the walk actually proceeds into
    // runDayPass — the path that exercises priorIndex hydration. Without this
    // the function returns early on `allEvents.length === 0`.
    const gmail: Event = {
      ts: dayStart + 14400,
      source: "gmail",
      type: "email_received",
      payload: { message_id: "m-prior-index-seed", subject: "seed", sender: "alice@x.com" },
      subjects: [],
    };
    insertEvent(db, gmail);

    const calls: CapturedCall[] = [];
    const result = await replay(db, {
      until: range.end,
      events: [gmail],
      fromDb: true,
      narrate: recordingNarrate(calls),
      log: noop,
      maxDayNarrations: 10,
      maxWeekNarrations: 10,
      maxSessionRollups: 10,
    });

    // 1. Day was re-narrated exactly once.
    expect(result.days_narrated).toBe(1);

    // 2. Sessions were NOT re-narrated (they were done, no new events).
    expect(result.sessions_narrated).toBe(0);

    // 3. The day narrator's rollup timeline must reference both children.
    //    Substance pipeline (2026-04-29): rollup rows now carry the child
    //    `content` (rich narrative), not just the 120-char `summary`. The
    //    engramRenderer prefers content and falls back to summary.
    const dayCalls = calls.filter((c) => c.grain === "day" && c.coord === DAY_COORD);
    expect(dayCalls.length).toBe(1);
    const dayCall = dayCalls[0]!;
    expect(dayCall.timeline).toContain("session A content");
    expect(dayCall.timeline).toContain("session B content");

    // 4. Day lego ended in 'done' with fresh (non-stale) content.
    const dayLego = getLego(db, DAY_COORD);
    expect(dayLego).toBeDefined();
    expect(dayLego!.state).toBe("done");
    expect(dayLego!.content).not.toBe(STALE_CONTENT);
    expect(dayLego!.content).toContain("fresh content");
  });
});
