import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/db/index";
import { getLastPollTs, setLastPollTs, naturalKey } from "../../src/db/index";
import type { Event } from "../../src/types";

function makeDb() {
  return openDb(":memory:");
}

function calendarEvent(payload: Record<string, unknown>): Event {
  return {
    ts: 1777000000,
    source: "calendar",
    type: "event_created",
    payload,
    subjects: [],
  };
}

describe("watermark helpers", () => {
  it("round-trips a timestamp for a known source", () => {
    const db = makeDb();
    setLastPollTs(db, "git", 1777000000);
    expect(getLastPollTs(db, "git")).toBe(1777000000);
  });

  it("returns null for an unknown source", () => {
    const db = makeDb();
    expect(getLastPollTs(db, "unknown")).toBeNull();
  });

  it("keys are independent across sources", () => {
    const db = makeDb();
    setLastPollTs(db, "git", 1777000000);
    setLastPollTs(db, "gmail", 1888000000);
    expect(getLastPollTs(db, "git")).toBe(1777000000);
    expect(getLastPollTs(db, "gmail")).toBe(1888000000);
  });

  it("overwrites on second set for same source", () => {
    const db = makeDb();
    setLastPollTs(db, "git", 1777000000);
    setLastPollTs(db, "git", 1999000000);
    expect(getLastPollTs(db, "git")).toBe(1999000000);
  });
});

describe("naturalKey — calendar", () => {
  it("prefers uid when present", () => {
    const key = naturalKey(calendarEvent({ uid: "abc123", event_id: "x", id: "y" }));
    expect(key).toContain("abc123");
  });

  it("falls back to event_id when uid is absent", () => {
    const key = naturalKey(calendarEvent({ event_id: "evt-x", id: "y" }));
    expect(key).toContain("evt-x");
  });

  it("falls back to id when uid and event_id are absent", () => {
    const key = naturalKey(calendarEvent({ id: "raw-id" }));
    expect(key).toContain("raw-id");
  });

  it("backward compat: event_id still works with no uid", () => {
    const key = naturalKey(calendarEvent({ event_id: "legacy-id" }));
    expect(key).toBe("legacy-id");
  });
});
