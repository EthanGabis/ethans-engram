// Session grouper — active/passive filtering (Rule 1).
//
// splitSessions clusters ONLY active events (claude, git, etc.) into sessions.
// Passive events (gmail, calendar) are dropped before clustering so inbound
// notifications don't keep a session "alive" through the night.

import { describe, it, expect } from "bun:test";
import { splitSessions, INACTIVITY_SEC } from "../../src/grouper/session";
import { TICK_SEC, tickStart } from "../../src/grouper/tick";
import type { Event } from "../../src/types";

// Tick-aligned to the epoch so every BASE+x with x < TICK_SEC sits in the
// same tick [BASE, BASE+TICK_SEC). Makes the tick math in each test obvious.
const BASE = Math.floor(1_780_000_000 / TICK_SEC) * TICK_SEC;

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

function calendar(ts: number, uid: string): Event {
  return {
    ts,
    source: "calendar",
    type: "event_scheduled",
    payload: { uid, title: "standup" },
    subjects: [],
  };
}

describe("splitSessions — active/passive filtering", () => {
  it("returns empty for empty input", () => {
    expect(splitSessions([])).toEqual([]);
  });

  it("clusters all-active events as before", () => {
    // First burst: 3 events all in tick T0 = [BASE, BASE+TICK_SEC).
    // Second burst: 2 events in tick T4 = [BASE+4*TICK_SEC, BASE+5*TICK_SEC).
    // Three empty ticks (T1, T2, T3) → gap = 4*TICK_SEC - TICK_SEC = 3*TICK_SEC = INACTIVITY_SEC
    // (merge, boundary). Need 5+ ticks apart for a split (gap > INACTIVITY_SEC).
    // Use 6*TICK_SEC: gap = 6*TICK_SEC - TICK_SEC = 5*TICK_SEC > 3*TICK_SEC → split.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 60, "u2"),
      claude(BASE + 120, "u3"),
      claude(BASE + 6 * TICK_SEC, "u4"),
      claude(BASE + 6 * TICK_SEC + 60, "u5"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.events).toHaveLength(3);
    expect(sessions[1]!.events).toHaveLength(2);
  });

  it("drops passives scattered between active events — passives don't extend boundaries", () => {
    // Two active bursts in tick T0 and tick T6, with five empty ticks between
    // (T1-T5). gap = 6*TICK_SEC - TICK_SEC = 5*TICK_SEC > INACTIVITY_SEC (3*TICK_SEC) → split.
    // Passives sprinkled across those empty ticks must NOT glue the
    // bursts into one session — they're filtered before tick clustering.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 60, "u2"),
      gmail(BASE + TICK_SEC + 60, "m1"), // passive in empty tick T1
      gmail(BASE + TICK_SEC + 600, "m2"), // passive in empty tick T1
      calendar(BASE + 2 * TICK_SEC + 300, "c1"), // passive in empty tick T2
      claude(BASE + 6 * TICK_SEC, "u3"), // next burst in tick T6
      claude(BASE + 6 * TICK_SEC + 60, "u4"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(2);
    // Session contents are ACTIVE events only — no gmail/calendar leaks in.
    for (const s of sessions) {
      for (const ev of s.events) {
        expect(["claude", "git"]).toContain(ev.source);
      }
    }
    expect(sessions[0]!.events.map((e) => e.payload.uuid)).toEqual(["u1", "u2"]);
    expect(sessions[1]!.events.map((e) => e.payload.uuid)).toEqual(["u3", "u4"]);
  });

  it("drops passives that land INSIDE an active run (no leak into session.events)", () => {
    // 5 actives in one cluster, with two passives sprinkled between.
    // All 5 actives are within INACTIVITY_SEC of each other — one session.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      gmail(BASE + 30, "m1"),
      claude(BASE + 60, "u2"),
      calendar(BASE + 90, "c1"),
      claude(BASE + 120, "u3"),
      claude(BASE + 180, "u4"),
      claude(BASE + 240, "u5"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.events).toHaveLength(5);
    for (const ev of sessions[0]!.events) {
      expect(ev.source).toBe("claude");
    }
  });

  it("returns empty when input is all-passive — no sessions exist without active work", () => {
    const events: Event[] = [
      gmail(BASE + 0, "m1"),
      gmail(BASE + 60, "m2"),
      calendar(BASE + 120, "c1"),
    ];
    expect(splitSessions(events)).toEqual([]);
  });

  it("unknown sources default to active (fail-safe)", () => {
    const events: Event[] = [
      { ts: BASE + 0, source: "slack", type: "message", payload: {}, subjects: [] },
      { ts: BASE + 60, source: "slack", type: "message", payload: {}, subjects: [] },
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.events).toHaveLength(2);
  });

  it("session end_ts is the last ACTIVE event ts, not the last passive", () => {
    // Actives in tick T0 = [BASE, BASE+TICK_SEC). A passive arrives later, in
    // tick T1. After filtering, the session contains only T0, so its boundaries
    // are the tick-aligned start/end of T0 — NOT extended by the passive's tick.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 60, "u2"),
      gmail(BASE + TICK_SEC + 1, "m1"), // passive in tick T1
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    // Tick-aligned: start = tickStart(first active), end = tickStart(last active) + TICK_SEC.
    expect(sessions[0]!.start_ts).toBe(tickStart(BASE + 0));
    expect(sessions[0]!.end_ts).toBe(tickStart(BASE + 60) + TICK_SEC);
    expect(sessions[0]!.end_ts).toBe(BASE + TICK_SEC);
  });

  it("respects INACTIVITY_SEC threshold on actives only", () => {
    // Tick-aligned semantics: the predicate is `gap > INACTIVITY_SEC` where
    // gap = next.tick.start_ts - prev.tick.end_ts.
    // INACTIVITY_SEC = 45 min = 3 * TICK_SEC. The boundary case is exactly
    // 3 empty ticks between (gap = 3*TICK_SEC = INACTIVITY_SEC → merge, strict >).
    // To force a split we need 4+ empty ticks, i.e. the next active lands at T5+.
    // Use T5: gap = 5*TICK_SEC - TICK_SEC = 4*TICK_SEC > INACTIVITY_SEC → split.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 5 * TICK_SEC, "u2"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(2);
    // Sanity: INACTIVITY_SEC = 3 * TICK_SEC in current config.
    expect(INACTIVITY_SEC).toBe(3 * TICK_SEC);
  });

  it("session start_ts and end_ts are TICK_SEC-aligned", () => {
    // Boundaries snap to the tick grid regardless of exact event timestamps.
    const events: Event[] = [
      claude(BASE + 123, "u1"),
      claude(BASE + 456, "u2"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.start_ts % TICK_SEC).toBe(0);
    expect(s.end_ts % TICK_SEC).toBe(0);
    expect(s.start_ts).toBe(BASE);
    expect(s.end_ts).toBe(BASE + TICK_SEC);
  });

  it("two ticks with exactly one empty tick between → merge", () => {
    // Tick T0 and tick T2 occupied, T1 empty. gap = T2.start - T0.end =
    // 2*TICK_SEC - TICK_SEC = TICK_SEC. Predicate `gap > INACTIVITY_SEC` is
    // strict, so TICK_SEC > TICK_SEC is false → MERGE into one session.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 2 * TICK_SEC, "u2"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.events).toHaveLength(2);
    expect(sessions[0]!.start_ts).toBe(BASE);
    expect(sessions[0]!.end_ts).toBe(BASE + 3 * TICK_SEC);
  });

  it("two ticks with four empty ticks between → split", () => {
    // Tick T0 and tick T5 occupied, T1-T4 empty. gap = 5*TICK_SEC - TICK_SEC
    // = 4*TICK_SEC > INACTIVITY_SEC (= 3*TICK_SEC) → SPLIT into two sessions.
    const events: Event[] = [
      claude(BASE + 0, "u1"),
      claude(BASE + 5 * TICK_SEC, "u2"),
    ];
    const sessions = splitSessions(events);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.start_ts).toBe(BASE);
    expect(sessions[0]!.end_ts).toBe(BASE + TICK_SEC);
    expect(sessions[1]!.start_ts).toBe(BASE + 5 * TICK_SEC);
    expect(sessions[1]!.end_ts).toBe(BASE + 6 * TICK_SEC);
  });
});
