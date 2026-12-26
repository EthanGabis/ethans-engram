// Fractal-compression guards for replayDirtyOnly.
//
// The dirty-only path used to re-read raw events for EVERY grain, producing
// 100K+ token day timelines that exceeded the LLM context window. The fix:
// each grain rolls up its children (tick→raw, session→tick legos,
// day→session legos + passive, week→day legos), mirroring the forward-walk
// fractal compression.
//
// These tests lock in:
//   1. The exported `buildTimelineForGrain` dispatcher produces the right
//      shape per grain (tick legos for session, session legos for day, etc.).
//   2. `replayDirtyOnly` end-to-end uses the compressed timeline — raw event
//      text from the window does NOT bleed into a session-grain narration.
//   3. No-empty-legos (2026-05-26): unnarrated children (dirty/pending/
//      done-with-empty-content) are EXCLUDED from the rendered timeline
//      entirely — no `(unnarrated · ...)` stub fallback. Stubs were the
//      pollution mechanism that propagated emptiness upward; absence
//      becomes structural.

import { describe, it, expect } from "bun:test";
import {
  openDb,
  upsertLego,
  naturalKey,
  type RawEventRow,
} from "../../src/db/index";
import {
  buildTimelineForGrain,
  replayDirtyOnly,
  type NarrateFn,
  type NarrateRequest,
  type NarrateResponse,
} from "../../src/replay/service";
import { tickStart, TICK_SEC } from "../../src/grouper/tick";
import { dayCoord, dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoord, weekCoordToTsRange } from "../../src/grouper/week";
import type { Event, Lego } from "../../src/types";

const BASE_TS = 1_780_000_000;

function makeDb() {
  return openDb(":memory:");
}

function noop() {
  /* swallow logs */
}

// Mirrors dirty-propagation-invariants.test.ts: persist a raw event WITHOUT
// running cascadeDirty, so seeded legos keep the state we choose.
function seedRawEvent(db: ReturnType<typeof openDb>, event: Event) {
  const nid = naturalKey(event);
  db.query(
    `INSERT OR IGNORE INTO raw_events (ts, source, type, payload, natural_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(event.ts, event.source, event.type, JSON.stringify(event.payload), nid);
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

function seedLego(db: ReturnType<typeof openDb>, lego: Lego) {
  upsertLego(db, lego);
}

// ---------------------------------------------------------------------------
// Step 1.7 — buildTimelineForGrain dispatcher (direct unit tests)
// ---------------------------------------------------------------------------

describe("buildTimelineForGrain — fractal compression per grain", () => {
  it("session grain: rolls up done atom legos with content; excludes done-empty (no-empty-legos)", () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);
    const sessionStart = t0;
    const sessionEnd = t0 + 3 * TICK_SEC;

    // Three child atoms: two narrated, one empty. Sessions now roll up atoms
    // directly (no intermediate tick layer).
    seedLego(db, {
      coord: `A-${t0}`,
      grain: "atom",
      start_ts: t0,
      end_ts: t0 + TICK_SEC,
      state: "done",
      stats: { event_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "",
      content: "first atom narrated content",
      summary: "first atom",
    });
    seedLego(db, {
      coord: `A-${t0 + TICK_SEC}`,
      grain: "atom",
      start_ts: t0 + TICK_SEC,
      end_ts: t0 + 2 * TICK_SEC,
      state: "done",
      stats: { event_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "",
      content: "second atom narrated content",
      summary: "second atom",
    });
    seedLego(db, {
      coord: `A-${t0 + 2 * TICK_SEC}`,
      grain: "atom",
      start_ts: t0 + 2 * TICK_SEC,
      end_ts: sessionEnd,
      state: "done",
      stats: { event_count: 1 },
      subjects: [],
      timeline: "",
      content: "", // empty — exercises the fallback
      summary: "",
    });

    // Raw event in the same window — MUST NOT appear in the timeline.
    seedRawEvent(db, claudeEvent(t0 + 30, "RAW_EVENT_TEXT_DO_NOT_LEAK", "u-leak"));

    const timeline = buildTimelineForGrain(
      db,
      { coord: `S-${sessionStart}`, grain: "session", start_ts: sessionStart, end_ts: sessionEnd },
      {},
    );

    // Done atoms with content appear in the timeline.
    expect(timeline).toContain("first atom narrated content");
    expect(timeline).toContain("second atom narrated content");
    // No-empty-legos (2026-05-26): the done-empty child is EXCLUDED entirely
    // from the timeline. No `(unnarrated · ...)` stub, no entry at all.
    // The done-empty lego row should also never have reached state='done' in
    // the first place (the abandoned-outcome path would have deleted it);
    // but if it slips through, the SQL filter excludes it from parent rollups.
    expect(timeline).not.toContain("(unnarrated");
    expect(timeline).not.toContain(`A-${t0 + 2 * TICK_SEC}`);
    expect(timeline).not.toContain("RAW_EVENT_TEXT_DO_NOT_LEAK");
  });

  it("day grain: rolls up done session legos with content; excludes done-empty (no-empty-legos)", () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);
    const dC = dayCoord(t0);
    const range = dayCoordToTsRange(dC)!;

    seedLego(db, {
      coord: `S-${range.start + 60}`,
      grain: "session",
      start_ts: range.start + 60,
      end_ts: range.start + 600,
      state: "done",
      stats: { event_count: 4, tick_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "",
      content: "morning session narrated content",
      summary: "morning",
    });
    seedLego(db, {
      coord: `S-${range.start + 7200}`,
      grain: "session",
      start_ts: range.start + 7200,
      end_ts: range.start + 7800,
      state: "done",
      stats: { event_count: 4, tick_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "",
      content: "", // unnarrated — fallback
      summary: "",
    });

    // Raw event in the day window — must not appear.
    seedRawEvent(db, claudeEvent(range.start + 100, "DAY_RAW_TEXT_DO_NOT_LEAK", "u-day"));

    const timeline = buildTimelineForGrain(
      db,
      { coord: dC, grain: "day", start_ts: range.start, end_ts: range.end },
      {},
    );

    // Done session with content appears.
    expect(timeline).toContain("morning session narrated content");
    // No-empty-legos: done-empty session is EXCLUDED — no stub, no coord.
    expect(timeline).not.toContain("(unnarrated");
    expect(timeline).not.toContain(`S-${range.start + 7200}`);
    expect(timeline).not.toContain("DAY_RAW_TEXT_DO_NOT_LEAK");
  });

  it("week grain: rolls up done day legos with content; excludes done-empty (no-empty-legos)", () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);
    const wC = weekCoord(t0);
    const range = weekCoordToTsRange(wC)!;
    const mondayCoord = dayCoord(range.start + 100);
    const tuesdayCoord = dayCoord(range.start + 86400 + 100);

    seedLego(db, {
      coord: mondayCoord,
      grain: "day",
      start_ts: range.start,
      end_ts: range.start + 86400,
      state: "done",
      stats: { session_count: 2, loose_atom_count: 0 },
      subjects: [],
      timeline: "",
      content: "monday day narrated content",
      summary: "monday",
    });
    seedLego(db, {
      coord: tuesdayCoord,
      grain: "day",
      start_ts: range.start + 86400,
      end_ts: range.start + 2 * 86400,
      state: "done",
      stats: { session_count: 1, loose_atom_count: 0 },
      subjects: [],
      timeline: "",
      content: "", // unnarrated
      summary: "",
    });

    // Raw event in the week window — must not appear.
    seedRawEvent(db, claudeEvent(range.start + 200, "WEEK_RAW_TEXT_DO_NOT_LEAK", "u-week"));

    const timeline = buildTimelineForGrain(
      db,
      { coord: wC, grain: "week", start_ts: range.start, end_ts: range.end },
      {},
    );

    // Done day with content appears.
    expect(timeline).toContain("monday day narrated content");
    // No-empty-legos: done-empty day is EXCLUDED — no stub, no coord.
    expect(timeline).not.toContain("(unnarrated");
    expect(timeline).not.toContain(tuesdayCoord);
    expect(timeline).not.toContain("WEEK_RAW_TEXT_DO_NOT_LEAK");
  });
});

// ---------------------------------------------------------------------------
// Step 1.6 — end-to-end through replayDirtyOnly
//
// Without the fix, a dirty session re-narration reads raw events directly,
// so the narrator sees `claudeEvent text` in the timeline. With the fix it
// rolls up child tick legos, so it sees `[tick] prior tick content`.
// ---------------------------------------------------------------------------

describe("replayDirtyOnly: session timeline is fractal-compressed", () => {
  it("session-grain dirty re-narration sees coord-prefixed atom content, NOT raw event text", async () => {
    const db = makeDb();
    const t0 = tickStart(BASE_TS);
    const sessionStart = t0;
    const sessionEnd = t0 + TICK_SEC;

    // DONE child atom with content the parent should consume.
    seedLego(db, {
      coord: `A-${t0}`,
      grain: "atom",
      start_ts: t0,
      end_ts: sessionEnd,
      state: "done",
      stats: { event_count: 4 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "(atom timeline)",
      content: "prior atom content",
      summary: "prior atom",
    });

    // DIRTY parent session — replayDirtyOnly will pick this up.
    seedLego(db, {
      coord: `S-${sessionStart}`,
      grain: "session",
      start_ts: sessionStart,
      end_ts: sessionEnd,
      state: "dirty",
      stats: { event_count: 4, tick_count: 1 },
      subjects: [{ id: "ethan", kind: "person", role: "actor" }],
      timeline: "(stale session timeline)",
      content: "",
      summary: "",
    });

    // Raw events in the session window — the OLD broken path would have
    // dumped these straight into the narrator timeline. The new path must
    // not.
    seedRawEvent(db, claudeEvent(sessionStart + 10, "claudeEvent text", "u1"));
    seedRawEvent(db, claudeEvent(sessionStart + 20, "claudeEvent text", "u2"));

    const captured: NarrateRequest[] = [];
    const stub: NarrateFn = async (req) => {
      captured.push(req);
      return {
        summary: `stub-${req.grain}-${req.coord}`,
        content: `stub content for ${req.coord}`,
        ok: true,
        raw: "",
        elapsedMs: 1,
      } satisfies NarrateResponse;
    };

    await replayDirtyOnly(
      db,
      stub,
      { maxAtomNarrations: 0, maxSessionRollups: 20, maxDayNarrations: 20, maxWeekNarrations: 20 },
      noop,
    );

    const sessionCall = captured.find((c) => c.grain === "session");
    expect(sessionCall).toBeDefined();
    // The narrator sees the done child atom's narrated content, NOT raw event text.
    expect(sessionCall!.timeline).toContain("prior atom content");
    expect(sessionCall!.timeline).not.toContain("claudeEvent text");
  });
});
