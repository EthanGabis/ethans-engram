// Tests for atom-grain dirty propagation cascade (Phase 11 — post tick drop).
//
// Two distinct cascade flows:
//   1. Atom re-narrated → dirty containing session (mirrors session→day cascade).
//      Loose atoms (no parent session) fall through to day directly.
//   2. New raw event inside existing atom range → DELETE-AND-RE-DETECT.
//      cascadeDirty() deletes the covering atom lego; replay() re-forms from raw.

import { describe, it, expect } from "bun:test";
import {
  openDb,
  upsertLego,
  cascadeDirty,
  deleteAtomLegoCoveringEventTs,
} from "../../src/db/index";
import { propagateDirtyFromNarration } from "../../src/db/dirty-propagation";
import { dayCoord } from "../../src/grouper/day";
import type { Event, Lego } from "../../src/types";

// 2026-05-22T10:00:00Z — well into 2026, mid-week, away from DST boundaries.
const BASE_TS = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000);

// Year-verification: must fire before any real test logic.
const BASE_ISO = new Date(BASE_TS * 1000).toISOString();
expect(BASE_ISO).toContain("2026");
if (!BASE_ISO.startsWith("2026")) {
  throw new Error(`BASE_TS year-check failed: ${BASE_ISO}`);
}

// ─── helpers ────────────────────────────────────────────────────────────────

function getState(db: ReturnType<typeof openDb>, coord: string): string | undefined {
  const row = db.query(`SELECT state FROM legos WHERE coord = ?`).get(coord) as
    | { state: string }
    | undefined;
  return row?.state;
}

function makeAtomLego(
  start_ts: number,
  end_ts: number,
  state: Lego["state"],
  event_ids: number[] = [],
): Lego {
  return {
    coord: `A-${start_ts}`,
    grain: "atom",
    start_ts,
    end_ts,
    state,
    stats: {
      source: "claude",
      scope_key: "test",
      event_count: event_ids.length,
      event_ids,
      voice: "first_person",
    } as any,
    subjects: [],
    timeline: "",
    content: "prior atom content",
    summary: "prior atom summary",
  } as Lego;
}

function makeSessionLego(start_ts: number, end_ts: number, state: Lego["state"]): Lego {
  return {
    coord: `S-${start_ts}`,
    grain: "session",
    start_ts,
    end_ts,
    state,
    stats: { event_count: 1 } as any,
    subjects: [],
    timeline: "",
    content: "session content",
    summary: "session summary",
  } as Lego;
}

function makeDayLego(ts: number, state: Lego["state"]): Lego {
  const dCoord = dayCoord(ts);
  return {
    coord: dCoord,
    grain: "day",
    start_ts: ts,
    end_ts: ts + 86400,
    state,
    stats: {} as any,
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
  } as Lego;
}

function makeClaudeEvent(ts: number, id?: number): Event {
  return {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text: `msg at ${ts}`, uuid: `uuid-${ts}` },
    subjects: [],
    id,
  };
}

// ─── Test 1: atom re-narration → containing session marked dirty ──────────

describe("propagateDirtyFromNarration: atom → containing session", () => {
  it("after atom narrates, containing session lego flips to dirty", () => {
    const db = openDb(":memory:");
    const sessStart = BASE_TS;
    const sessEnd = BASE_TS + 7200;
    const atomStart = sessStart + 60;

    upsertLego(db, makeSessionLego(sessStart, sessEnd, "done"));
    upsertLego(db, makeAtomLego(atomStart, atomStart + 300, "done"));

    propagateDirtyFromNarration(db, { grain: "atom", start_ts: atomStart }, true);

    expect(getState(db, `S-${sessStart}`)).toBe("dirty");
  });

  it("does NOT propagate when contentChanged=false (reuse-persist)", () => {
    const db = openDb(":memory:");
    const sessStart = BASE_TS;
    const atomStart = sessStart + 60;

    upsertLego(db, makeSessionLego(sessStart, sessStart + 7200, "done"));
    upsertLego(db, makeAtomLego(atomStart, atomStart + 300, "done"));

    propagateDirtyFromNarration(db, { grain: "atom", start_ts: atomStart }, false);

    expect(getState(db, `S-${sessStart}`)).toBe("done");
  });
});

// ─── Test 2: loose atom (no parent session) falls through to day ──────────

describe("propagateDirtyFromNarration: loose atom → day fallback", () => {
  it("loose atom with no covering session dirties the parent day", () => {
    const db = openDb(":memory:");
    const atomStart = BASE_TS + 30;
    const dCoord = dayCoord(atomStart);

    upsertLego(db, makeDayLego(BASE_TS, "done"));

    propagateDirtyFromNarration(db, { grain: "atom", start_ts: atomStart }, true);

    expect(getState(db, dCoord)).toBe("dirty");
  });
});

// ─── Test 3: DELETE-AND-RE-DETECT scenario (N2 correctness) ─────────────────

describe("cascadeDirty: new raw event inside existing atom range → DELETE atom lego", () => {
  it("atom lego covering new event ts is deleted, not flipped dirty", () => {
    const db = openDb(":memory:");
    const atomStart = BASE_TS;
    const atomEnd = BASE_TS + 600;
    const atomCoord = `A-${atomStart}`;

    upsertLego(db, makeAtomLego(atomStart, atomEnd, "done", [1, 2]));
    expect(getState(db, atomCoord)).toBe("done");

    const newEvent = makeClaudeEvent(BASE_TS + 300);
    cascadeDirty(db, newEvent, true);

    const surviving = db
      .query(`SELECT * FROM legos WHERE coord = ?`)
      .get(atomCoord) as any;
    expect(surviving).toBeNull();
  });

  it("deleteAtomLegoCoveringEventTs returns the coord of the deleted atom", () => {
    const db = openDb(":memory:");
    const atomStart = BASE_TS;
    const atomEnd = BASE_TS + 600;
    const atomCoord = `A-${atomStart}`;

    upsertLego(db, makeAtomLego(atomStart, atomEnd, "done", [1]));

    const deleted = deleteAtomLegoCoveringEventTs(db, BASE_TS + 100);
    expect(deleted).toBe(atomCoord);

    const row = db.query(`SELECT * FROM legos WHERE coord = ?`).get(atomCoord);
    expect(row).toBeNull();
  });

  it("deleteAtomLegoCoveringEventTs returns null when no atom covers ts", () => {
    const db = openDb(":memory:");
    const result = deleteAtomLegoCoveringEventTs(db, BASE_TS + 999);
    expect(result).toBeNull();
  });

  it("cascadeDirty returns deleted atom coord in dirtied array", () => {
    const db = openDb(":memory:");
    const atomStart = BASE_TS;
    const atomEnd = BASE_TS + 600;
    const atomCoord = `A-${atomStart}`;

    upsertLego(db, makeAtomLego(atomStart, atomEnd, "done", [1]));

    const newEvent = makeClaudeEvent(BASE_TS + 200);
    const dirtied = cascadeDirty(db, newEvent, true);

    expect(dirtied).toContain(atomCoord);
  });
});

// ─── Test 4: Full cascade integration — atom deleted, day dirtied ─────────

describe("cascadeDirty: full cascade integration — atom deleted, day dirtied", () => {
  it("cascadeDirty deletes covering atom AND dirties the containing day", () => {
    const db = openDb(":memory:");

    const atomStart = BASE_TS;
    const atomEnd = BASE_TS + 60;
    const atomCoord = `A-${atomStart}`;

    const dCoord = dayCoord(BASE_TS);

    upsertLego(db, makeAtomLego(atomStart, atomEnd, "done", [1, 2]));
    upsertLego(db, makeDayLego(BASE_TS, "done"));

    const newEvent = makeClaudeEvent(BASE_TS + 30);
    cascadeDirty(db, newEvent, true);

    // Atom is deleted.
    const atomRow = db.query(`SELECT * FROM legos WHERE coord = ?`).get(atomCoord) as any;
    expect(atomRow).toBeNull();

    // Day is dirty.
    expect(getState(db, dCoord)).toBe("dirty");
  });
});
