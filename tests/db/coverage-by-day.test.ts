// Unit tests for dbCoverageByDay — JS-side day bucketing via dayCoord so we
// stay TZ-correct regardless of server locale / SQLite settings.

import { describe, it, expect } from "bun:test";
import { openDb, insertEvent, dbCoverageByDay } from "../../src/db";
import { dayCoord } from "../../src/grouper/day";
import type { Event } from "../../src/types";

function makeDb() {
  return openDb(":memory:");
}

describe("dbCoverageByDay", () => {
  it("returns {} on empty DB", () => {
    const db = makeDb();
    const result = dbCoverageByDay(db, 0, 2000000000);
    expect(result).toEqual({});
  });

  it("buckets events by day × source with correct counts", () => {
    const db = makeDb();
    // APR_14 2026 UTC start: 1776384000
    const APR_14 = 1776384000;
    const DAY = 86400;
    // Day 1: 2 claude + 1 gmail
    insertEvent(db, { ts: APR_14 + 100,  source: "claude", type: "user_said",    payload: { text: "a", uuid: "u1" }, subjects: [] });
    insertEvent(db, { ts: APR_14 + 200,  source: "claude", type: "user_said",    payload: { text: "b", uuid: "u2" }, subjects: [] });
    insertEvent(db, { ts: APR_14 + 300,  source: "gmail",  type: "email_received", payload: { message_id: "m1", subject: "s", snippet: "sn" }, subjects: [] });
    // Day 2: 1 claude + 1 gmail
    insertEvent(db, { ts: APR_14 + DAY + 100, source: "claude", type: "user_said",    payload: { text: "c", uuid: "u3" }, subjects: [] });
    insertEvent(db, { ts: APR_14 + DAY + 200, source: "gmail",  type: "email_received", payload: { message_id: "m2", subject: "s", snippet: "sn" }, subjects: [] });

    const result = dbCoverageByDay(db, APR_14, APR_14 + 2 * DAY);
    const days = Object.keys(result).sort();
    expect(days.length).toBe(2);

    // Day keys must be dayCoord-derived (DST-safe via Intl). Verify they match.
    const d1 = dayCoord(APR_14 + 100);
    const d2 = dayCoord(APR_14 + DAY + 100);
    expect(result[d1]).toBeDefined();
    expect(result[d2]).toBeDefined();
    expect(result[d1]!.claude).toBe(2);
    expect(result[d1]!.gmail).toBe(1);
    expect(result[d2]!.claude).toBe(1);
    expect(result[d2]!.gmail).toBe(1);
  });

  it("excludes agent_read events (DISPLAYABLE_EVENT_SQL filter)", () => {
    const db = makeDb();
    const APR_14 = 1776384000;
    // 10 agent_read noise rows — must not appear in any day bucket.
    for (let i = 0; i < 10; i++) {
      insertEvent(db, {
        ts: APR_14 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    // One legitimate event should survive.
    insertEvent(db, {
      ts: APR_14 + 500,
      source: "claude",
      type: "user_said",
      payload: { text: "real", uuid: "u-real" },
      subjects: [],
    });
    const result = dbCoverageByDay(db, APR_14, APR_14 + 86400);
    const d = dayCoord(APR_14 + 500);
    expect(result[d]).toBeDefined();
    expect(result[d]!.claude).toBe(1);
    expect(result[d]!.agent).toBeUndefined();
  });

  it("date bucketing uses dayCoord (same events → same coord)", () => {
    const db = makeDb();
    // Start from a timestamp firmly inside an Israel-local day. dayCoord uses
    // Israel TZ via clock.ts, so we pick a ts whose Israel-local day is fully
    // inside a single 24h window and place the 3 events within that same day.
    const anchor = 1776400000; // 2026-04-14 inside Israel-local day
    const anchorCoord = dayCoord(anchor);
    for (const off of [0, 3600, 7200]) {
      insertEvent(db, {
        ts: anchor + off,
        source: "claude",
        type: "user_said",
        payload: { text: `e-${off}`, uuid: `u-${off}` },
        subjects: [],
      });
    }
    const result = dbCoverageByDay(db, anchor, anchor + 86400);
    const days = Object.keys(result);
    // All three events are within a 2h span; they must bucket under ONE coord.
    expect(days.length).toBe(1);
    const d = days[0]!;
    expect(result[d]!.claude).toBe(3);
    expect(d).toBe(anchorCoord);
  });
});
