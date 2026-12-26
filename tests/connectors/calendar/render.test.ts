// Calendar renderer tests. Calendar events are ALWAYS-PASSIVE prose:
// scheduling artifacts, not active behavior. The renderer concatenates
// up to three optional clauses: title (required), "at {loc}" (optional),
// and "with N people" (optional). See src/connectors/calendar/render.ts.

import { describe, it, expect } from "bun:test";
import { calendarRenderer } from "../../../src/connectors/calendar/render";
import type { Event } from "../../../src/types";

function evt(payload: Record<string, unknown>): Event {
  return { ts: 1_780_000_000, source: "calendar", type: "event_scheduled", payload, subjects: [] };
}

describe("calendarRenderer", () => {
  it("title only — no location, no attendees", () => {
    const out = calendarRenderer(evt({ title: "Standup" }), {});
    expect(out).toBe(`A calendar event titled "Standup" was scheduled`);
  });

  it("title + location", () => {
    const out = calendarRenderer(evt({ title: "Lunch", location: "Sushi place" }), {});
    expect(out).toBe(`A calendar event titled "Lunch" was scheduled at Sushi place`);
  });

  it("title + 1 attendee → 'with 1 person' (singular)", () => {
    const out = calendarRenderer(evt({ title: "1:1", attendees: ["alice@x.com"] }), {});
    expect(out).toBe(`A calendar event titled "1:1" was scheduled with 1 person`);
  });

  it("title + multiple attendees → 'with N people' (plural)", () => {
    const out = calendarRenderer(
      evt({ title: "Sync", attendees: ["a@x", "b@x", "c@x"] }),
      {},
    );
    expect(out).toBe(`A calendar event titled "Sync" was scheduled with 3 people`);
  });

  it("title + location + attendees (full shape)", () => {
    const out = calendarRenderer(
      evt({ title: "Demo", location: "HQ", attendees: ["a@x", "b@x"] }),
      {},
    );
    expect(out).toBe(`A calendar event titled "Demo" was scheduled at HQ with 2 people`);
  });

  it("falls back to summary when title absent", () => {
    const out = calendarRenderer(evt({ summary: "Workshop" }), {});
    expect(out).toBe(`A calendar event titled "Workshop" was scheduled`);
  });

  it("falls back to '(untitled)' when neither title nor summary present", () => {
    const out = calendarRenderer(evt({}), {});
    expect(out).toBe(`A calendar event titled "(untitled)" was scheduled`);
  });
});
