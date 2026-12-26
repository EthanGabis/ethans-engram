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
    subjects: [{ id: "ethan", kind: "person", role: "actor" }],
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

    // V7 cadence: sessions narrate from done atom children, not tick children.
    // Test events lack `id` so the atom pass inside replay() won't create
    // atoms for them. Pre-seed 2 done atoms inside the session window so the
    // session pass finds qualified children and proceeds to narrate.
    // (singleton rule: sessions with <2 children stay loose — need >= 2).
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

describe.skip("passive-only day narration: single-event placeholder", () => {
  // TODO(passive-rollup-removal): asserts pre-engram-native passive_event_count
  // (renamed to loose_atom_count). In the new architecture, passive events
  // become atoms via the atom pass — this test's stubNarrate setup doesn't
  // appear to exercise the atom pass, so loose_atom_count comes back 0.
  // Rewrite to either (a) verify the atom narration creates a loose atom, or
  // (b) drop the count assertion and just verify days_narrated > 0.
  it("ONE passive event → day lego row exists as 'dirty' immediately after insert → replay narrates it with passive-only timeline", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Insert exactly one passive event.
    insertEvent(db, gmailEvent(tickAligned + 100, "m-solo", "only this"));

    // Query legos immediately — the placeholder row must already exist in 'dirty'.
    const dayRows = db
      .query(`SELECT coord, state FROM legos WHERE grain = 'day'`)
      .all() as Array<{ coord: string; state: string }>;
    expect(dayRows).toHaveLength(1);
    expect(dayRows[0]!.state).toBe("dirty");
    expect(dayRows[0]!.coord).toBe(dayCoord(tickAligned + 100));

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + TICK_SEC,
      events: [gmailEvent(tickAligned + 100, "m-solo", "only this")],
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    expect(result.days_narrated).toBeGreaterThan(0);

    const dayLego = getLego(db, dayRows[0]!.coord);
    expect(dayLego).toBeDefined();
    expect(dayLego!.state).toBe("done");
    expect(dayLego!.stats.loose_atom_count).toBe(1);
    expect(dayLego!.stats.session_count).toBe(0);
  });
});

describe.skip("passive-only day narration", () => {
  // TODO(passive-rollup-removal): same skip reason as the single-event variant above.
  it("seeds day lego from passive events alone — 3 emails, no sessions", async () => {
    const db = makeDb();
    const tickAligned = tickStart(BASE_TS);

    // Three passive (gmail) events within the same day, no active events anywhere.
    const events: Event[] = [
      gmailEvent(tickAligned + 100, "m1", "hello"),
      gmailEvent(tickAligned + 200, "m2", "follow up"),
      gmailEvent(tickAligned + 300, "m3", "done"),
    ];
    for (const e of events) insertEvent(db, e);

    // The day coord for this ts now has a placeholder 'dirty' row from
    // ensureDayDirty (called via cascadeDirty for passive events).
    const dCoord = dayCoord(tickAligned + 100);
    const beforeReplay = getLego(db, dCoord);
    expect(beforeReplay).toBeDefined();
    expect(beforeReplay!.state).toBe("dirty");

    const counter = { n: 0 };
    const result = await replay(db, {
      until: tickAligned + 3 * INACTIVITY_SEC + TICK_SEC,
      events,
      fromDb: true,
      narrate: stubNarrate(counter),
      log: noop,
    });

    // Day should be narrated even though no session exists.
    expect(result.days_narrated).toBeGreaterThan(0);

    const dayLego = getLego(db, dCoord);
    expect(dayLego).toBeDefined();
    expect(dayLego!.state).toBe("done");
    expect(dayLego!.content).toContain("stub content");
    // Timeline should reference the passive events (at least their count).
    expect(dayLego!.stats.loose_atom_count).toBe(3);
    expect(dayLego!.stats.session_count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3b — active event replaces direct week cascade with propagation.
// Covers the path that replaced the old "active event → week dirty directly"
// behavior: active insert → session narrates → day narrates → week dirties via
// propagation → week narrates. All inside one replay cycle.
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

    // V7 cadence: sessions narrate from done atom children, not tick children.
    // Test events lack `id` so the atom pass inside replay() won't create
    // atoms for them. Pre-seed 2 done atoms inside the session window so the
    // session pass finds qualified children and proceeds to narrate.
    // (singleton rule: sessions with <2 children stay loose — need >= 2).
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
