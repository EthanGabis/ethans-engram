import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { serializeCoord, parseCoord, coordToTsRange, disambiguate } from "../../src/orchestrator/coord";
import { _resetTZForTest } from "../../src/clock";

beforeAll(() => {
  // Lock TZ to UTC for deterministic time formatting in tests.
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

describe("serializeCoord", () => {
  it("atom produces A-YYYY-MM-DDTHH:mm:ss", () => {
    const ts = Date.UTC(2026, 4, 15, 18, 4, 32) / 1000;
    expect(serializeCoord("atom", ts)).toBe("A-2026-05-15T18:04:32");
  });

  it("session produces S-YYYY-MM-DDTHH:mm (no seconds)", () => {
    const ts = Date.UTC(2026, 4, 15, 20, 55, 0) / 1000;
    expect(serializeCoord("session", ts)).toBe("S-2026-05-15T20:55");
  });

  it("day produces D-YYYY-MM-DD", () => {
    const ts = Date.UTC(2026, 4, 15, 12, 0, 0) / 1000;
    expect(serializeCoord("day", ts)).toBe("D-2026-05-15");
  });

  it("week produces W-YYYY-MM-DD (Sunday-of-week, matches production)", () => {
    // 2026-05-15 is a Friday. Sunday of that week is 2026-05-10.
    const ts = Date.UTC(2026, 4, 15, 12, 0, 0) / 1000;
    expect(serializeCoord("week", ts)).toBe("W-2026-05-10");
  });

  it("atom preserves zero-padding for single-digit components", () => {
    // 2026-01-03 04:05:06 UTC — all components <10
    const ts = Date.UTC(2026, 0, 3, 4, 5, 6) / 1000;
    expect(serializeCoord("atom", ts)).toBe("A-2026-01-03T04:05:06");
  });

  it("session minute-precision drops seconds (e.g., :30 not :32)", () => {
    // 2026-05-15 17:30:45 UTC — session should round down to :30, not include :45
    const ts = Date.UTC(2026, 4, 15, 17, 30, 45) / 1000;
    expect(serializeCoord("session", ts)).toBe("S-2026-05-15T17:30");
  });
});

describe("parseCoord", () => {
  it("parses atom coord", () => {
    expect(parseCoord("A-2026-05-15T18:04:32")).toEqual({
      grain: "atom",
      body: "2026-05-15T18:04:32",
    });
  });

  it("parses atom coord with disambiguator", () => {
    expect(parseCoord("A-2026-05-15T18:04:32~2")).toEqual({
      grain: "atom",
      body: "2026-05-15T18:04:32",
      disambig: 2,
    });
  });

  it("parses atom coord with higher disambiguator", () => {
    expect(parseCoord("A-2026-05-15T18:04:32~17")).toEqual({
      grain: "atom",
      body: "2026-05-15T18:04:32",
      disambig: 17,
    });
  });

  it("parses session coord", () => {
    expect(parseCoord("S-2026-05-15T20:55")).toEqual({
      grain: "session",
      body: "2026-05-15T20:55",
    });
  });

  it("parses session coord with disambiguator", () => {
    expect(parseCoord("S-2026-05-15T20:55~2")).toEqual({
      grain: "session",
      body: "2026-05-15T20:55",
      disambig: 2,
    });
  });

  it("parses day coord", () => {
    expect(parseCoord("D-2026-05-15")).toEqual({
      grain: "day",
      body: "2026-05-15",
    });
  });

  it("parses week coord", () => {
    expect(parseCoord("W-2026-05-10")).toEqual({
      grain: "week",
      body: "2026-05-10",
    });
  });

  it("returns null for unknown grain prefix", () => {
    expect(parseCoord("X-2026-05-15")).toBeNull();
  });

  it("returns null for old opaque format (new DB never has these)", () => {
    expect(parseCoord("S-1778876100")).toBeNull();
    expect(parseCoord("A-12668")).toBeNull();
  });

  it("returns null for empty / garbage input", () => {
    expect(parseCoord("")).toBeNull();
    expect(parseCoord("not-a-coord")).toBeNull();
    expect(parseCoord("S-")).toBeNull();
  });

  it("rejects malformed datetime in atom coord", () => {
    expect(parseCoord("A-2026-05-15T18:04")).toBeNull();       // missing seconds
    expect(parseCoord("A-2026-5-15T18:04:32")).toBeNull();     // missing leading zero in month
    expect(parseCoord("A-26-05-15T18:04:32")).toBeNull();      // 2-digit year
    expect(parseCoord("A-2026-05-15 18:04:32")).toBeNull();    // space instead of T
  });

  it("rejects session coord with seconds (session is minute-precision only)", () => {
    expect(parseCoord("S-2026-05-15T20:55:00")).toBeNull();
  });

  it("rejects day coord with time component", () => {
    expect(parseCoord("D-2026-05-15T00:00")).toBeNull();
  });
});

describe("serialize → parse round-trip", () => {
  it("roundtrips atom coord", () => {
    const ts = Date.UTC(2026, 4, 15, 18, 4, 32) / 1000;
    const coord = serializeCoord("atom", ts);
    const parsed = parseCoord(coord);
    expect(parsed?.grain).toBe("atom");
    expect(parsed?.body).toBe("2026-05-15T18:04:32");
  });

  it("roundtrips session coord", () => {
    const ts = Date.UTC(2026, 4, 15, 20, 55, 0) / 1000;
    const coord = serializeCoord("session", ts);
    expect(parseCoord(coord)?.grain).toBe("session");
  });

  it("roundtrips day coord", () => {
    const ts = Date.UTC(2026, 4, 15, 0, 0, 0) / 1000;
    const coord = serializeCoord("day", ts);
    expect(parseCoord(coord)?.grain).toBe("day");
  });

  it("roundtrips week coord", () => {
    const ts = Date.UTC(2026, 4, 15, 12, 0, 0) / 1000;
    const coord = serializeCoord("week", ts);
    expect(parseCoord(coord)?.grain).toBe("week");
  });
});

describe("coordToTsRange", () => {
  it("returns 86400-second range for day coord", () => {
    const range = coordToTsRange("D-2026-05-15");
    expect(range).not.toBeNull();
    expect(range!.end - range!.start).toBe(86400);
  });

  it("returns 7-day range for week coord", () => {
    const range = coordToTsRange("W-2026-05-10");
    expect(range).not.toBeNull();
    expect(range!.end - range!.start).toBe(7 * 86400);
  });

  it("returns null for atom (caller queries lego row)", () => {
    expect(coordToTsRange("A-2026-05-15T18:04:32")).toBeNull();
  });

  it("returns null for session (caller queries lego row)", () => {
    expect(coordToTsRange("S-2026-05-15T20:55")).toBeNull();
  });

  it("returns null for invalid coord", () => {
    expect(coordToTsRange("not-a-coord")).toBeNull();
    expect(coordToTsRange("")).toBeNull();
  });
});

describe("disambiguate", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE legos (
        coord TEXT PRIMARY KEY,
        grain TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        state TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
    `);
  });

  it("returns the original coord if no collision", () => {
    expect(disambiguate(db, "A-2026-05-15T18:04:32")).toBe("A-2026-05-15T18:04:32");
  });

  it("appends ~2 if base coord exists", () => {
    db.prepare(`INSERT INTO legos VALUES (?, 'atom', 0, 0, 'pending', 0)`).run("A-2026-05-15T18:04:32");
    expect(disambiguate(db, "A-2026-05-15T18:04:32")).toBe("A-2026-05-15T18:04:32~2");
  });

  it("appends ~3 if base AND ~2 exist", () => {
    const insert = db.prepare(`INSERT INTO legos VALUES (?, 'atom', 0, 0, 'pending', 0)`);
    insert.run("A-2026-05-15T18:04:32");
    insert.run("A-2026-05-15T18:04:32~2");
    expect(disambiguate(db, "A-2026-05-15T18:04:32")).toBe("A-2026-05-15T18:04:32~3");
  });

  it("skips holes (returns first available)", () => {
    const insert = db.prepare(`INSERT INTO legos VALUES (?, 'atom', 0, 0, 'pending', 0)`);
    insert.run("A-2026-05-15T18:04:32");
    // Don't insert ~2 — it's a hole
    insert.run("A-2026-05-15T18:04:32~3");
    expect(disambiguate(db, "A-2026-05-15T18:04:32")).toBe("A-2026-05-15T18:04:32~2");
  });

  it("throws after 100 collisions (runaway protection)", () => {
    const insert = db.prepare(`INSERT INTO legos VALUES (?, 'atom', 0, 0, 'pending', 0)`);
    insert.run("A-2026-05-15T18:04:32");
    for (let i = 2; i < 100; i++) {
      insert.run(`A-2026-05-15T18:04:32~${i}`);
    }
    expect(() => disambiguate(db, "A-2026-05-15T18:04:32")).toThrow(/runaway/);
  });
});
