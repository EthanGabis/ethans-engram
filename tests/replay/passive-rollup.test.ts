// Passive events (things that happened to the user) in the day rollup.

import { describe, it, expect } from "bun:test";
import { openDb, insertEvent } from "../../src/db/index";
import { buildPassiveRollup } from "../../src/replay/service";

const T = 1_780_000_000;
const lines = (db: ReturnType<typeof openDb>) =>
  buildPassiveRollup(db, T, T + 100).map((e) => String((e.payload as { one_line: string }).one_line));

describe("buildPassiveRollup", () => {
  it("renders each calendar event through its connector renderer", () => {
    const db = openDb(":memory:");
    insertEvent(db, { ts: T + 10, source: "calendar", type: "event_scheduled", active: false, payload: { uid: "1", title: "Standup" }, subjects: [] });
    insertEvent(db, { ts: T + 20, source: "calendar", type: "event_scheduled", active: false, payload: { uid: "2", title: "Dentist", location: "Main St" }, subjects: [] });
    expect(lines(db)).toEqual([
      'A calendar event titled "Standup" was scheduled',
      'A calendar event titled "Dentist" was scheduled at Main St',
    ]);
  });

  it("collapses non-direct emails into one count line", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 3; i++) {
      insertEvent(db, { ts: T + i, source: "gmail", type: "email_received", active: false, payload: { message_id: `m${i}`, sender: "news@x.com", subject: "Sale" }, subjects: [] });
    }
    expect(lines(db)).toEqual(["(plus 3 mailing-list / non-direct emails arrived)"]);
  });

  it("leaves active events out", () => {
    const db = openDb(":memory:");
    insertEvent(db, { ts: T + 1, source: "gmail", type: "email_received", active: true, payload: { message_id: "m", sender: "bob@x.com", subject: "Hi" }, subjects: [] });
    expect(lines(db)).toEqual([]);
  });
});
