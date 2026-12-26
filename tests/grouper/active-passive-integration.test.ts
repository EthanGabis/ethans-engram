// Active/passive integration — exercises all 3 rules end-to-end:
//   Rule 1: splitSessions emits active-only sessions.
//   Rule 3: insertEvent → cascadeDirty dirties the right grains per event class.
//   (Rule 2, the day-narration blend, is covered by downstream replay tests;
//    we verify its input shape indirectly via splitSessions + getRawEvents.)
//
// Uses an in-memory DB + stubbed lego rows to check state transitions.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { openDb, upsertLego, insertEvent, getLego } from "../../src/db/index";
import { splitSessions, INACTIVITY_SEC } from "../../src/grouper/session";
import { dayCoord } from "../../src/grouper/day";
import { weekCoord } from "../../src/grouper/week";
import type { Event, Lego } from "../../src/types";

const BASE = 1_780_000_000; // arbitrary ~2026 timestamp

function claude(ts: number, uuid: string): Event {
  return {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text: "x", uuid },
    subjects: [],
  };
}

function gmail(ts: number, msgId: string): Event {
  return {
    ts,
    source: "gmail",
    type: "email_received",
    payload: { message_id: msgId, subject: "hi", sender: "alice@x.com" },
    subjects: [],
  };
}

function seedDoneLego(db: ReturnType<typeof openDb>, partial: Omit<Lego, "state">): void {
  upsertLego(db, { ...partial, state: "done" });
}

describe("active/passive — splitSessions integration", () => {
  it("mixed stream: 10 claude over 2h + 3 emails during + 2 emails 3h later → 1 session of 10 actives", () => {
    const events: Event[] = [];
    // 10 claude events, spaced ~12 min apart (< INACTIVITY_SEC), spanning ~2h.
    for (let i = 0; i < 10; i++) {
      events.push(claude(BASE + i * 12 * 60, `u${i}`));
    }
    // 3 emails sprinkled during the claude window.
    events.push(gmail(BASE + 15 * 60, "m1"));
    events.push(gmail(BASE + 45 * 60, "m2"));
    events.push(gmail(BASE + 75 * 60, "m3"));
    // 2 emails 3h after the last claude event (way past INACTIVITY_SEC).
    const lastClaudeTs = BASE + 9 * 12 * 60;
    events.push(gmail(lastClaudeTs + 3 * 3600, "m4"));
    events.push(gmail(lastClaudeTs + 3 * 3600 + 600, "m5"));

    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.events).toHaveLength(10); // not 12, not 13
    for (const ev of sessions[0]!.events) {
      expect(ev.source).toBe("claude");
    }
  });
});

describe("active/passive — cascadeDirty differentiation (Rule 3)", () => {
  // Force legacy cascadeDirty path — these tests verify that code path explicitly.
  // Phase 11 dropped tick grain; day-coord dirtying is now the primary cascade.
  let prevOrchestrator: string | undefined;
  beforeEach(() => { prevOrchestrator = process.env.ENGRAM_ORCHESTRATOR; process.env.ENGRAM_ORCHESTRATOR = "0"; });
  afterEach(() => { if (prevOrchestrator === undefined) delete process.env.ENGRAM_ORCHESTRATOR; else process.env.ENGRAM_ORCHESTRATOR = prevOrchestrator; });

  it("passive event insert: day flips dirty; session + week stay done", () => {
    const db = openDb(":memory:");
    const ts = BASE + INACTIVITY_SEC * 10; // arbitrary

    const dCoord = dayCoord(ts);
    const wCoord = weekCoord(ts);
    const sCoord = `S-${ts - 300}`;

    // Seed session + day + week as done. Session window contains ts.
    seedDoneLego(db, {
      coord: sCoord, grain: "session",
      start_ts: ts - 1200, end_ts: ts + 1200,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });
    seedDoneLego(db, {
      coord: dCoord, grain: "day",
      start_ts: ts - 3600, end_ts: ts + 3600,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });
    seedDoneLego(db, {
      coord: wCoord, grain: "week",
      start_ts: ts - 7 * 86400, end_ts: ts + 7 * 86400,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });

    const result = insertEvent(db, gmail(ts, "m-passive"));
    expect(result.inserted).toBe(true);

    const session = getLego(db, sCoord)!;
    const day = getLego(db, dCoord)!;
    const week = getLego(db, wCoord)!;

    expect(day.state).toBe("dirty");
    expect(session.state).toBe("done"); // passive skips session
    expect(week.state).toBe("done"); // passive skips week

    expect(result.dirtied.sort()).toEqual([dCoord].sort());
  });

  it("active event insert: day flips dirty; session + week stay done (propagation-only)", () => {
    const db = openDb(":memory:");
    const ts = BASE + INACTIVITY_SEC * 20;

    const dCoord = dayCoord(ts);
    const wCoord = weekCoord(ts);
    const sCoord = `S-${ts - 300}`;

    seedDoneLego(db, {
      coord: sCoord, grain: "session",
      start_ts: ts - 1200, end_ts: ts + 1200,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });
    seedDoneLego(db, {
      coord: dCoord, grain: "day",
      start_ts: ts - 3600, end_ts: ts + 3600,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });
    seedDoneLego(db, {
      coord: wCoord, grain: "week",
      start_ts: ts - 7 * 86400, end_ts: ts + 7 * 86400,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });

    const result = insertEvent(db, claude(ts, "u-active"));
    expect(result.inserted).toBe(true);

    expect(getLego(db, sCoord)!.state).toBe("done"); // session dirtied via propagation, not direct cascade
    expect(getLego(db, dCoord)!.state).toBe("dirty");
    // Week dirtied via day-narrate-complete propagation, not directly by events.
    expect(getLego(db, wCoord)!.state).toBe("done");

    expect(result.dirtied.sort()).toEqual([dCoord].sort());
  });

  it("passive insert with no session lego present: only day dirty (no cascade error)", () => {
    const db = openDb(":memory:");
    const ts = BASE + INACTIVITY_SEC * 30;

    const dCoord = dayCoord(ts);
    const wCoord = weekCoord(ts);

    seedDoneLego(db, {
      coord: dCoord, grain: "day",
      start_ts: ts - 3600, end_ts: ts + 3600,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });
    seedDoneLego(db, {
      coord: wCoord, grain: "week",
      start_ts: ts - 7 * 86400, end_ts: ts + 7 * 86400,
      stats: {}, subjects: [], timeline: "", content: "c", summary: "s",
    });

    const result = insertEvent(db, gmail(ts, "m-alone"));
    expect(result.inserted).toBe(true);

    expect(getLego(db, dCoord)!.state).toBe("dirty");
    expect(getLego(db, wCoord)!.state).toBe("done"); // passive doesn't touch week
    expect(result.dirtied.sort()).toEqual([dCoord].sort());
  });
});
