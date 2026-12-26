import { describe, it, expect } from "bun:test";
import { openDb, upsertLego } from "../../src/db/index";
import {
  parentCoordOf,
  childGrainsFor,
  childLegos,
  parentLegoOf,
} from "../../src/db/membership";
import { dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoordToTsRange } from "../../src/grouper/week";
import type { Lego } from "../../src/types";

// Israel-TZ boundary fixtures. Saturday Apr 18, 2026 belongs to the week
// W-2026-04-12 (Sunday-start weeks). Sunday Apr 19 belongs to W-2026-04-19.
const SAT_RANGE = dayCoordToTsRange("D-2026-04-18")!;
const SUN_RANGE = dayCoordToTsRange("D-2026-04-19")!;
const W_APR12_RANGE = weekCoordToTsRange("W-2026-04-12")!;
const W_APR19_RANGE = weekCoordToTsRange("W-2026-04-19")!;
const SAT_NOON = SAT_RANGE.start + 12 * 3600;
const SAT_2330 = SAT_RANGE.start + 23 * 3600 + 30 * 60;
const SUN_0045 = SUN_RANGE.start + 45 * 60;
const SUN_NOON = SUN_RANGE.start + 12 * 3600;

function mkLego(overrides: Partial<Lego> & Pick<Lego, "coord" | "grain" | "start_ts" | "end_ts">): Lego {
  return {
    state: "done",
    stats: {},
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
    ...overrides,
  };
}

describe("parentCoordOf (pure)", () => {
  it("week has no parent", () => {
    expect(parentCoordOf({ grain: "week", start_ts: SAT_NOON })).toBeNull();
  });

  it("Saturday day lego parents to preceding Sunday's week (W-2026-04-12)", () => {
    expect(parentCoordOf({ grain: "day", start_ts: SAT_RANGE.start })).toBe("W-2026-04-12");
  });

  it("Sunday day lego parents to W-2026-04-19", () => {
    expect(parentCoordOf({ grain: "day", start_ts: SUN_RANGE.start })).toBe("W-2026-04-19");
  });

  it("session starting Saturday 23:30 parents to D-2026-04-18 (not Sunday)", () => {
    expect(parentCoordOf({ grain: "session", start_ts: SAT_2330 })).toBe("D-2026-04-18");
  });

  it("subject grain has no parent on the time axis", () => {
    expect(parentCoordOf({ grain: "subject", start_ts: SAT_NOON })).toBeNull();
  });
});

describe("childGrainsFor", () => {
  it("week → [day]", () => {
    expect(childGrainsFor("week")).toEqual(["day"]);
  });
  it("day → [session, atom]", () => {
    expect(childGrainsFor("day")).toEqual(["session", "atom"]);
  });
  it("session → [atom]", () => {
    expect(childGrainsFor("session")).toEqual(["atom"]);
  });
  it("atom → []", () => {
    expect(childGrainsFor("atom")).toEqual([]);
  });
});

describe("membership round-trip invariants (DB-seeded)", () => {
  function seed() {
    const db = openDb(":memory:");
    const weekApr12 = mkLego({
      coord: "W-2026-04-12",
      grain: "week",
      start_ts: W_APR12_RANGE.start,
      end_ts: W_APR12_RANGE.end,
    });
    const weekApr19 = mkLego({
      coord: "W-2026-04-19",
      grain: "week",
      start_ts: W_APR19_RANGE.start,
      end_ts: W_APR19_RANGE.end,
    });
    const daySat = mkLego({
      coord: "D-2026-04-18",
      grain: "day",
      start_ts: SAT_RANGE.start,
      end_ts: SAT_RANGE.end,
    });
    const daySun = mkLego({
      coord: "D-2026-04-19",
      grain: "day",
      start_ts: SUN_RANGE.start,
      end_ts: SUN_RANGE.end,
    });
    upsertLego(db, weekApr12);
    upsertLego(db, weekApr19);
    upsertLego(db, daySat);
    upsertLego(db, daySun);
    return { db, weekApr12, weekApr19, daySat, daySun };
  }

  it("W-2026-04-12 children include Saturday but NOT Sunday", () => {
    const { db, weekApr12 } = seed();
    const coords = childLegos(db, weekApr12).map((l) => l.coord);
    expect(coords).toContain("D-2026-04-18");
    expect(coords).not.toContain("D-2026-04-19");
  });

  it("W-2026-04-19 children include Sunday but NOT Saturday", () => {
    const { db, weekApr19 } = seed();
    const coords = childLegos(db, weekApr19).map((l) => l.coord);
    expect(coords).toContain("D-2026-04-19");
    expect(coords).not.toContain("D-2026-04-18");
  });

  it("parentLegoOf(Saturday) returns W-2026-04-12", () => {
    const { db, daySat } = seed();
    const parent = parentLegoOf(db, daySat);
    expect(parent?.coord).toBe("W-2026-04-12");
  });

  it("parentLegoOf(Sunday) returns W-2026-04-19", () => {
    const { db, daySun } = seed();
    const parent = parentLegoOf(db, daySun);
    expect(parent?.coord).toBe("W-2026-04-19");
  });

  it("parentLegoOf(week) is undefined", () => {
    const { db, weekApr12 } = seed();
    expect(parentLegoOf(db, weekApr12)).toBeUndefined();
  });
});

describe("session boundary — starts Saturday 23:30, ends Sunday 00:45", () => {
  function seedWithSession() {
    const db = openDb(":memory:");
    upsertLego(
      db,
      mkLego({
        coord: "D-2026-04-18",
        grain: "day",
        start_ts: SAT_RANGE.start,
        end_ts: SAT_RANGE.end,
      }),
    );
    upsertLego(
      db,
      mkLego({
        coord: "D-2026-04-19",
        grain: "day",
        start_ts: SUN_RANGE.start,
        end_ts: SUN_RANGE.end,
      }),
    );
    const session = mkLego({
      coord: "S-midnight-crosser",
      grain: "session",
      start_ts: SAT_2330,
      end_ts: SUN_0045,
    });
    upsertLego(db, session);
    // Also an unambiguous Sunday-noon session so D-2026-04-19 has one.
    const sundaySession = mkLego({
      coord: "S-sunday-noon",
      grain: "session",
      start_ts: SUN_NOON,
      end_ts: SUN_NOON + 600,
    });
    upsertLego(db, sundaySession);
    return { db, session, sundaySession };
  }

  it("parentLegoOf(session) returns Saturday (based on start_ts)", () => {
    const { db, session } = seedWithSession();
    const parent = parentLegoOf(db, session);
    expect(parent?.coord).toBe("D-2026-04-18");
  });

  it("Saturday's children include the midnight-crossing session", () => {
    const { db } = seedWithSession();
    const daySat: Lego = {
      coord: "D-2026-04-18",
      grain: "day",
      start_ts: SAT_RANGE.start,
      end_ts: SAT_RANGE.end,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "",
      summary: "",
    };
    const coords = childLegos(db, daySat).map((l) => l.coord);
    expect(coords).toContain("S-midnight-crosser");
  });

  it("Sunday's children do NOT include the midnight-crossing session", () => {
    const { db } = seedWithSession();
    const daySun: Lego = {
      coord: "D-2026-04-19",
      grain: "day",
      start_ts: SUN_RANGE.start,
      end_ts: SUN_RANGE.end,
      state: "done",
      stats: {},
      subjects: [],
      timeline: "",
      content: "",
      summary: "",
    };
    const coords = childLegos(db, daySun).map((l) => l.coord);
    expect(coords).not.toContain("S-midnight-crosser");
    expect(coords).toContain("S-sunday-noon");
  });
});
