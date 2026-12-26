import { describe, it, expect } from "bun:test";
import { openDb, upsertLego } from "../../src/db/index";
import {
  closeStaleSessions,
  closeStaleWindows,
} from "../../src/db/close-helpers";
import { INACTIVITY_SEC } from "../../src/grouper/session";
import type { Lego } from "../../src/types";

function mkLego(overrides: Partial<Lego> & Pick<Lego, "coord" | "grain" | "start_ts" | "end_ts">): Lego {
  return {
    state: "empty",
    stats: {},
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
    ...overrides,
  };
}

function getState(db: ReturnType<typeof openDb>, coord: string): string | undefined {
  const row = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as
    | { state: string }
    | undefined;
  return row?.state;
}

// Base timestamp — far in the past so it doesn't interact with real time.
const BASE = 1_700_000_000;

describe("closeStaleSessions", () => {
  it("flips an empty session past the inactivity window to dirty", () => {
    const db = openDb(":memory:");
    const start = BASE;
    const end = start + 600;
    upsertLego(db, mkLego({ coord: "S-old", grain: "session", start_ts: start, end_ts: end }));
    const now = end + INACTIVITY_SEC + 1;
    const flipped = closeStaleSessions(db, now);
    expect(flipped).toBe(1);
    expect(getState(db, "S-old")).toBe("dirty");
  });

  it("does NOT flip a session still within the inactivity window", () => {
    const db = openDb(":memory:");
    const start = BASE;
    const end = start + 600;
    upsertLego(db, mkLego({ coord: "S-live", grain: "session", start_ts: start, end_ts: end }));
    const now = end + INACTIVITY_SEC - 1;
    const flipped = closeStaleSessions(db, now);
    expect(flipped).toBe(0);
    expect(getState(db, "S-live")).toBe("empty");
  });

  it("does NOT flip a session exactly at the inactivity boundary (exclusive threshold)", () => {
    const db = openDb(":memory:");
    const start = BASE;
    const end = start + 600;
    upsertLego(db, mkLego({ coord: "S-boundary", grain: "session", start_ts: start, end_ts: end }));
    const now = end + INACTIVITY_SEC; // (now - end) == INACTIVITY_SEC, NOT > INACTIVITY_SEC
    const flipped = closeStaleSessions(db, now);
    expect(flipped).toBe(0);
    expect(getState(db, "S-boundary")).toBe("empty");
  });

  it("does NOT flip a session already in 'done' state", () => {
    const db = openDb(":memory:");
    const start = BASE;
    const end = start + 600;
    upsertLego(db, mkLego({ coord: "S-done", grain: "session", start_ts: start, end_ts: end, state: "done" }));
    const now = end + INACTIVITY_SEC + 1;
    const flipped = closeStaleSessions(db, now);
    expect(flipped).toBe(0);
    expect(getState(db, "S-done")).toBe("done");
  });
});

describe("closeStaleWindows", () => {
  it("flips stale sessions and returns flipped count", () => {
    const db = openDb(":memory:");
    const sessStart = BASE + 10000;
    const sessEnd = sessStart + 600;

    upsertLego(db, mkLego({ coord: "S-stale", grain: "session", start_ts: sessStart, end_ts: sessEnd }));

    const now = sessEnd + INACTIVITY_SEC + 1;
    const total = closeStaleWindows(db, now);
    expect(total).toBe(1);
    expect(getState(db, "S-stale")).toBe("dirty");
  });

  it("returns 0 when nothing needs flipping", () => {
    const db = openDb(":memory:");
    const total = closeStaleWindows(db, BASE);
    expect(total).toBe(0);
  });
});
