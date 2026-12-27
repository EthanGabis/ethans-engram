// Cascade-propagation tests for the always-fresh cascade design.
//
// These exercise the upward-only propagation hooks added to replay/service.ts:
// after a session persists state='done', its parent day flips to dirty; after
// a day persists state='done', its parent week flips to dirty. Combined with
// the in-loop day+week passes, a full chain session→day→week can complete
// within a single replay() call.
//
// All LLM calls are stubbed via ReplayOptions.narrate — no network.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import {
  openDb,
  insertEvent,
  getLego,
  markDayDirtyFromSessionTs,
  markWeekDirtyFromDayTs,
  upsertLego,
} from "../../src/db/index";
import { replay, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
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

const BASE_TS = 1_780_000_000; // arbitrary, ~2026

function makeDb() {
  return openDb(":memory:");
}

function claudeEvent(ts: number, text: string, uuid: string): Event {
  return {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text, uuid },
    subjects: [{ id: "nora", kind: "person", role: "actor" }],
  };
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

function stubNarrate(counter: { n: number }): NarrateFn {
  return async (req): Promise<NarrateResponse> => {
    counter.n += 1;
    return {
      summary: `stub-${req.grain}-${req.coord}`,
      content: `stub content for ${req.coord} (timeline bytes=${req.timeline.length})`,
      ok: true,
      raw: "",
      elapsedMs: 1,
    };
  };
}

function noop() {
  /* swallow logs */
}

// ---------------------------------------------------------------------------
// Scenario 1 — session→day propagation
// ---------------------------------------------------------------------------

describe("cascade propagation: session→day", () => {
  it("after a session narrates, its parent day flips to dirty (or narrates in the same pass)", async () => {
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

    // Sessions are narrated from done atoms. The test events have no `id`, so replay() creates no atoms
    // for them. Seed 2 done atoms in the session window; a session with fewer than 2 children is skipped.
    upsertLego(db, {
      coord: `A-${tickAligned}`,
      grain: "atom",
      start_ts: tickAligned,
      end_ts: tickAligned + 60,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 1",
      summary: "stub atom summary 1",
    });
    upsertLego(db, {
      coord: `A-${tickAligned + 60}`,
      grain: "atom",
      start_ts: tickAligned + 60,
      end_ts: tickAligned + 120,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 2",
      summary: "stub atom summary 2",
    });

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + 2 * TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Session should be narrated.
    expect(result.sessions_narrated).toBeGreaterThan(0);

    // With in-loop day pass, the day should also be narrated inside the same replay.
    expect(result.days_narrated).toBeGreaterThan(0);

    const dCoord = dayCoord(tickAligned + 10);
    const dayLego = getLego(db, dCoord);
    expect(dayLego).toBeDefined();
    expect(dayLego!.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 — day→week propagation
// ---------------------------------------------------------------------------

describe("cascade propagation: day→week", () => {
  it("after a day narrates, its parent week flips to dirty (or narrates in the same pass)", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Events spanning 2 tick windows — session forms (singleton rule requires >=2 children).
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "one", "u1"),
      claudeEvent(tickAligned + 20, "two", "u2"),
      claudeEvent(tickAligned + TICK_SEC + 10, "three", "u3"),
      claudeEvent(tickAligned + TICK_SEC + 20, "four", "u4"),
    ];
    for (const e of events) insertEvent(db, e);

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + 2 * TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Week should be narrated as well thanks to in-loop cascading.
    expect(result.weeks_narrated).toBeGreaterThan(0);

    const wCoord = weekCoord(tickAligned + 10);
    const weekLego = getLego(db, wCoord);
    expect(weekLego).toBeDefined();
    expect(weekLego!.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Scenario 3 — passive-only day (no active events at all)
// ---------------------------------------------------------------------------

describe("a day with passive events only", () => {
  it.each([1, 3])("is dirty after the insert and is narrated without a session (%d emails)", async (n) => {
    const db = makeDb();
    const start = tickStart(BASE_TS);
    const events = Array.from({ length: n }, (_, i) => gmailEvent(start + 100 * (i + 1), `m${i}`, `mail ${i}`));
    for (const e of events) insertEvent(db, e);

    const coord = dayCoord(start + 100);
    expect(getLego(db, coord)!.state).toBe("dirty");

    // The test events have no id, so replay() makes no atoms for them.
    for (const e of events) {
      upsertLego(db, {
        coord: `A-${e.ts}`, grain: "atom", start_ts: e.ts, end_ts: e.ts, state: "done",
        stats: {}, subjects: [], timeline: "", content: "atom text", summary: "atom summary",
      });
    }

    const result = await replay(db, {
      until: start + 3 * INACTIVITY_SEC + TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate({ n: 0 }),
      log: noop,
    });

    expect(result.days_narrated).toBeGreaterThan(0);
    const day = getLego(db, coord)!;
    expect(day.state).toBe("done");
    expect(day.content).toContain("stub content");
    expect(day.stats).toMatchObject({ loose_atom_count: n, session_count: 0 });
  });
});

// ---------------------------------------------------------------------------
// Scenario 3b — an active event reaches the week through propagation: the session is narrated, then the
// day, then the week, in one replay cycle.
// ---------------------------------------------------------------------------

describe("active event → replay cycle → day narrated → week becomes dirty (propagation replaces direct cascade)", () => {
  it("exercises the full propagation chain for an active (claude) event", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Active events spanning 2 tick windows — produces 2 ticks → session forms
    // (singleton rule: sessions with <2 children stay loose for day grain).
    const events: Event[] = [
      claudeEvent(tickAligned + 10, "one", "u1"),
      claudeEvent(tickAligned + 20, "two", "u2"),
      claudeEvent(tickAligned + TICK_SEC + 10, "three", "u3"),
      claudeEvent(tickAligned + TICK_SEC + 20, "four", "u4"),
    ];
    for (const e of events) insertEvent(db, e);

    // Pre-replay: week lego exists as an 'empty' placeholder (cascadeDirty
    // upserts via ensureWeekLego — reactive-daemon eager placeholder), but
    // it has NOT been directly dirtied by the event. Only day→week propagation
    // after day narration should flip it.
    const wCoord = weekCoord(tickAligned + 10);
    const weekBeforeReplay = getLego(db, wCoord);
    expect(weekBeforeReplay).toBeDefined();
    expect(weekBeforeReplay!.state).toBe("empty");

    // Seed 2 done atoms in the session window, as above.
    upsertLego(db, {
      coord: `A-${tickAligned}`,
      grain: "atom",
      start_ts: tickAligned,
      end_ts: tickAligned + 60,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 1",
      summary: "stub atom summary 1",
    });
    upsertLego(db, {
      coord: `A-${tickAligned + 60}`,
      grain: "atom",
      start_ts: tickAligned + 60,
      end_ts: tickAligned + 120,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "stub atom content 2",
      summary: "stub atom summary 2",
    });

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + 2 * TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Full chain completed inside one replay cycle.
    expect(result.sessions_narrated).toBeGreaterThan(0);
    expect(result.days_narrated).toBeGreaterThan(0);
    expect(result.weeks_narrated).toBeGreaterThan(0);

    const weekLego = getLego(db, wCoord);
    expect(weekLego).toBeDefined();
    expect(weekLego!.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Scenario 4 — full chain: passive insert → day narrates → week narrates
// ---------------------------------------------------------------------------

describe("full chain: passive → day → week", () => {
  it("passive event triggers day via cascadeDirty; day narration triggers week via propagation", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    const events: Event[] = [
      gmailEvent(tickAligned + 100, "m-chain", "chain test"),
    ];
    for (const e of events) insertEvent(db, e);

    // Check that cascadeDirty did NOT directly DIRTY the week — it now
    // upserts an 'empty' placeholder via ensureWeekLego, but propagation
    // remains the only path to flip the week to 'dirty'.
    const wCoord = weekCoord(tickAligned + 100);
    const weekBefore = getLego(db, wCoord);
    expect(weekBefore).toBeDefined();
    expect(weekBefore!.state).toBe("empty");

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Day narrated.
    expect(result.days_narrated).toBeGreaterThan(0);
    // Week narrated via propagation in the same replay.
    expect(result.weeks_narrated).toBeGreaterThan(0);

    const weekLego = getLego(db, wCoord);
    expect(weekLego).toBeDefined();
    expect(weekLego!.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Scenario 5 — idempotency of propagation helpers
// ---------------------------------------------------------------------------

describe("propagation helpers — idempotency", () => {
  it("markDayDirtyFromSessionTs on non-existent day coord is a safe no-op", () => {
    const db = makeDb();
    const result = markDayDirtyFromSessionTs(db, BASE_TS);
    expect(result).toBe(false);
    // No row was created.
    expect(getLego(db, dayCoord(BASE_TS))).toBeUndefined();
  });

  it("markDayDirtyFromSessionTs on an already-dirty day coord is a no-op", () => {
    const db = makeDb();
    const dCoord = dayCoord(BASE_TS);
    upsertLego(db, {
      coord: dCoord,
      grain: "day",
      start_ts: BASE_TS - 3600,
      end_ts: BASE_TS + 3600,
      state: "dirty",
      stats: {},
      subjects: [],
      timeline: "",
      content: "",
      summary: "",
    });
    const result = markDayDirtyFromSessionTs(db, BASE_TS);
    expect(result).toBe(false); // markLegoDirty only flips done→dirty
    expect(getLego(db, dCoord)!.state).toBe("dirty");
  });

  it("markDayDirtyFromSessionTs on a done day coord flips it to dirty", () => {
    const db = makeDb();
    const dCoord = dayCoord(BASE_TS);
    upsertLego(db, {
      coord: dCoord,
      grain: "day",
      start_ts: BASE_TS - 3600,
      end_ts: BASE_TS + 3600,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "content",
      summary: "summary",
    });
    const result = markDayDirtyFromSessionTs(db, BASE_TS);
    expect(result).toBe(true);
    expect(getLego(db, dCoord)!.state).toBe("dirty");
  });

  it("markWeekDirtyFromDayTs flips a done week to dirty; no-op on missing week", () => {
    const db = makeDb();
    const wCoord = weekCoord(BASE_TS);
    // First call: no week → no-op.
    expect(markWeekDirtyFromDayTs(db, BASE_TS)).toBe(false);

    upsertLego(db, {
      coord: wCoord,
      grain: "week",
      start_ts: BASE_TS - 7 * 86400,
      end_ts: BASE_TS + 86400,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "content",
      summary: "summary",
    });
    expect(markWeekDirtyFromDayTs(db, BASE_TS)).toBe(true);
    expect(getLego(db, wCoord)!.state).toBe("dirty");
  });
});
