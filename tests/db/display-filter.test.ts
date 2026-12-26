// Phase 3 — isDisplayableEvent unification.
//
// Anchors the behavior of the display-path query (getRawEventsForDisplay)
// and the flipped default in getRawEvents: infrastructure events like
// agent_read never appear in display queries unless the caller explicitly
// opts in via includeInfrastructure: true.

import { describe, it, expect } from "bun:test";
import { openDb, insertEvent, getRawEvents, getRawEventsForDisplay, dbCoverage, upsertLego } from "../../src/db";
import { buildCompactLegoView } from "../../src/cli/compact-view";
import type { Event, Lego } from "../../src/types";

function makeDb() {
  return openDb(":memory:");
}

describe("isDisplayableEvent / getRawEventsForDisplay", () => {
  it("getRawEventsForDisplay excludes agent_read by default", () => {
    const db = makeDb();
    for (let i = 0; i < 100; i++) {
      insertEvent(db, {
        ts: 1000 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: "test", note_id: `r_${i}` },
        subjects: [],
      });
    }
    insertEvent(db, {
      ts: 2000,
      source: "claude",
      type: "user_said",
      payload: { text: "hello", uuid: "u-hello" },
      subjects: [],
    });
    const rows = getRawEventsForDisplay(db, { limit: 1000 });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe("user_said");
  });

  it("getRawEvents with includeInfrastructure:true returns all events", () => {
    const db = makeDb();
    insertEvent(db, {
      ts: 1000,
      source: "agent",
      type: "agent_read",
      payload: { cmd: "x", note_id: "r_x" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 2000,
      source: "claude",
      type: "user_said",
      payload: { text: "y", uuid: "u-y" },
      subjects: [],
    });
    const rows = getRawEvents(db, { limit: 1000, includeInfrastructure: true });
    expect(rows).toHaveLength(2);
  });

  it("getRawEvents default excludes infrastructure (flipped default)", () => {
    const db = makeDb();
    insertEvent(db, {
      ts: 1000,
      source: "agent",
      type: "agent_read",
      payload: { cmd: "x", note_id: "r_default" },
      subjects: [],
    });
    const rows = getRawEvents(db, { limit: 1000 });
    expect(rows).toHaveLength(0);
  });

  it("compact-view shape.sources reflects only non-agent_read events", () => {
    const db = makeDb();
    const dayStart = 1776384000;
    const dayEnd = dayStart + 86400;

    // Seed N agent_read (infrastructure) + K legitimate agent notes in the lego window.
    const N = 8;
    const K = 2;
    for (let i = 0; i < N; i++) {
      insertEvent(db, {
        ts: dayStart + 100 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_${i}` },
        subjects: [],
      });
    }
    for (let i = 0; i < K; i++) {
      insertEvent(db, {
        ts: dayStart + 500 + i,
        source: "agent",
        type: "note_observation",
        payload: { text: `obs ${i}`, note_id: `n_${i}` },
        subjects: [],
      });
    }

    const lego: Lego = {
      coord: "D-2026-04-14",
      grain: "day",
      start_ts: dayStart,
      end_ts: dayEnd,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "c",
      summary: "s",
    };
    upsertLego(db, lego);

    const view = buildCompactLegoView({ lego, children: [], event_ids: [] }, db);

    // shape.sources is formatted as "agent K" (not "agent N+K") because the
    // display filter excludes agent_read from the events query.
    expect(view.shape.sources).toContain(`agent ${K}`);
    expect(view.shape.sources).not.toContain(`agent ${N + K}`);
  });

  it("compact-view shape.sources is '(none)' for a lego window with only agent_read", () => {
    const db = makeDb();
    const dayStart = 1776470400; // D-2026-04-15
    const dayEnd = dayStart + 86400;

    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        ts: dayStart + 100 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_ar_only_${i}` },
        subjects: [],
      });
    }

    const lego: Lego = {
      coord: "D-2026-04-15",
      grain: "day",
      start_ts: dayStart,
      end_ts: dayEnd,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "c",
      summary: "s",
    };
    upsertLego(db, lego);

    const view = buildCompactLegoView({ lego, children: [], event_ids: [] }, db);
    expect(view.shape.sources).toBe("(none)");
  });

  it("dbCoverage excludes agent_read from counts", () => {
    const db = makeDb();
    for (let i = 0; i < 50; i++) {
      insertEvent(db, {
        ts: 1000 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_cov_${i}` },
        subjects: [],
      });
    }
    insertEvent(db, {
      ts: 2000,
      source: "agent",
      type: "note_observation",
      payload: { text: "note", note_id: "n_cov" },
      subjects: [],
    });
    const cov = dbCoverage(db);
    // agent source should show 1, not 51
    expect(cov.agent?.count).toBe(1);
  });

  it("getRawEvents honors --type agent_read when includeInfrastructure is set", () => {
    // Regression guard: the CLI raw branch sets includeInfrastructure:true
    // when --type is passed, so the type filter can match infrastructure
    // types directly. Without that flag, the default display filter would
    // swallow all rows and return an empty result.
    const db = makeDb();
    for (let i = 0; i < 3; i++) {
      insertEvent(db, {
        ts: 1000 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_opt_${i}` },
        subjects: [],
      });
    }
    const rows = getRawEvents(db, {
      type: "agent_read",
      includeInfrastructure: true,
      limit: 100,
    });
    expect(rows.length).toBe(3);
    expect(rows.every((r) => r.type === "agent_read")).toBe(true);
  });
});
