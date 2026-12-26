import { describe, it, expect } from "bun:test";
import { openDb, setState, getState } from "../../src/db/index";

function makeDb() {
  return openDb(":memory:");
}

describe("replay_cursor key rename", () => {
  it("setState writes to replay_cursor, not last_poll_ts", () => {
    const db = makeDb();
    const ts = 1776603685;
    setState(db, "replay_cursor", String(ts));

    expect(getState(db, "replay_cursor")).toBe(String(ts));
    expect(getState(db, "last_poll_ts")).toBeUndefined();
  });

  it("replay_cursor value is a numeric string", () => {
    const db = makeDb();
    setState(db, "replay_cursor", "1776603685");

    const val = getState(db, "replay_cursor");
    expect(val).toBeDefined();
    expect(Number.isNaN(parseInt(val!, 10))).toBe(false);
  });

  it("last_poll_ts returns undefined when only replay_cursor was written", () => {
    const db = makeDb();
    setState(db, "replay_cursor", "1776603685");

    expect(getState(db, "last_poll_ts")).toBeUndefined();
  });
});
