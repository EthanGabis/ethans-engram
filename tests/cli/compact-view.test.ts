import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { buildCompactLegoView } from "../../src/cli/compact-view";
import { truncateActor, prettyDirtyLegos } from "../../src/cli/fmt";
import { upsertLego, insertEvent } from "../../src/db";
import { dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoordToTsRange } from "../../src/grouper/week";
import { setSimulatedTime, clearSimulatedTime, fmtLocal } from "../../src/clock";
import type { Lego, Event } from "../../src/types";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function openInMemoryDb(): Database {
  const db = new Database(":memory:");
  const schemaPath = join(import.meta.dir, "../../src/db/schema.sql");
  db.exec(readFileSync(schemaPath, "utf-8"));
  const cols = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "references_json")) {
    db.exec(`ALTER TABLE raw_events ADD COLUMN references_json TEXT`);
  }
  if (!cols.some((c) => c.name === "active")) {
    db.exec(`ALTER TABLE raw_events ADD COLUMN active INTEGER`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_events_active ON raw_events(active)`);
  }
  return db;
}

function makeLego(partial: Partial<Lego> & Pick<Lego, "coord" | "grain" | "start_ts" | "end_ts">): Lego {
  return {
    state: "done",
    stats: {},
    subjects: [],
    timeline: "",
    content: "test content",
    summary: "test summary",
    ...partial,
  };
}

describe("summarizeWhen — day off-by-one fix", () => {
  let db: Database;

  beforeEach(() => {
    db = openInMemoryDb();
    setSimulatedTime(1745280000); // fixed reference
  });

  afterEach(() => {
    db.close();
    clearSimulatedTime();
  });

  it("day lego absolute portion shows the day's own date, not next day", () => {
    const range = dayCoordToTsRange("D-2026-04-21");
    expect(range).not.toBeNull();
    const lego = makeLego({
      coord: "D-2026-04-21",
      grain: "day",
      start_ts: range!.start,
      end_ts: range!.end,
    });
    upsertLego(db, lego);

    const view = buildCompactLegoView(
      { lego, children: [], event_ids: [] },
      db,
    );

    // absolute portion should contain "2026-04-21", NOT "2026-04-22"
    expect(view.when_absolute).toBe("2026-04-21");
    expect(view.when_absolute).not.toContain("2026-04-22");
    // legacy `when` also contains correct absolute
    expect(view.when).toContain("2026-04-21");
    expect(view.when).not.toContain("2026-04-22");
  });

  it("week lego absolute range uses last-included day, not exclusive upper bound", () => {
    // pick a week coord and verify its end isn't the next week's first day
    const range = weekCoordToTsRange("W-2026-04-19");
    expect(range).not.toBeNull();
    const lego = makeLego({
      coord: "W-2026-04-19",
      grain: "week",
      start_ts: range!.start,
      end_ts: range!.end,
    });
    upsertLego(db, lego);

    const view = buildCompactLegoView(
      { lego, children: [], event_ids: [] },
      db,
    );

    // start should match fmtLocal(start_ts).slice(5,10)
    const expectedStart = fmtLocal(range!.start).slice(5, 10);
    // end should be based on end_ts - 1 (last included second), NOT end_ts itself
    const expectedEnd = fmtLocal(range!.end - 1).slice(5, 10);
    const wrongEnd = fmtLocal(range!.end).slice(5, 10);

    expect(view.when_absolute).toBe(`${expectedStart}–${expectedEnd}`);
    expect(view.when_absolute).not.toContain(wrongEnd === expectedEnd ? "__impossible__" : wrongEnd);
  });
});

describe("buildCompactLegoView — when_relative + when_absolute fields", () => {
  let db: Database;

  beforeEach(() => {
    db = openInMemoryDb();
    setSimulatedTime(1745280000);
  });

  afterEach(() => {
    db.close();
    clearSimulatedTime();
  });

  it("exposes both when_relative and when_absolute as non-empty strings", () => {
    const range = dayCoordToTsRange("D-2026-04-21")!;
    const lego = makeLego({
      coord: "D-2026-04-21",
      grain: "day",
      start_ts: range.start,
      end_ts: range.end,
    });
    upsertLego(db, lego);

    const view = buildCompactLegoView(
      { lego, children: [], event_ids: [] },
      db,
    );

    expect(typeof view.when_relative).toBe("string");
    expect(view.when_relative.length).toBeGreaterThan(0);
    expect(typeof view.when_absolute).toBe("string");
    expect(view.when_absolute.length).toBeGreaterThan(0);
    // when should be the concatenation form
    expect(view.when).toBe(`${view.when_relative} · ${view.when_absolute}`);
  });
});

describe("buildCompactLegoView — actors carry full-length IDs", () => {
  let db: Database;

  beforeEach(() => {
    db = openInMemoryDb();
    setSimulatedTime(1745280000);
  });

  afterEach(() => {
    db.close();
    clearSimulatedTime();
  });

  it("returns untruncated actor IDs (no ellipsis)", () => {
    const range = dayCoordToTsRange("D-2026-04-21")!;
    const lego = makeLego({
      coord: "D-2026-04-21",
      grain: "day",
      start_ts: range.start,
      end_ts: range.end,
    });
    upsertLego(db, lego);

    const longId = "753a4dff-6e54-40f0-be4b-4da1c685ec14";
    const event: Event = {
      ts: range.start + 3600,
      source: "claude",
      type: "user_said",
      payload: { text: "hello" },
      subjects: [{ id: longId, kind: "person", role: "actor" }],
    };
    insertEvent(db, event);

    const view = buildCompactLegoView(
      { lego, children: [], event_ids: [] },
      db,
    );

    expect(view.actors).toContain(longId);
    expect(view.actors.some((a) => a === longId)).toBe(true);
    // No actor should contain an ellipsis character
    expect(view.actors.every((a) => !a.includes("…"))).toBe(true);
  });
});

describe("prettyDirtyLegos — singular/plural footer", () => {
  it("singular when 1 row", () => {
    const out = prettyDirtyLegos(
      [{ coord: "D-2026-04-21", grain: "day", dirty_since: 1745280000, content_len: 0 }],
      1745280100,
    );
    expect(out).toContain("1 dirty lego ");
    expect(out).not.toContain("1 dirty legos");
  });
  it("plural when 2+ rows", () => {
    const out = prettyDirtyLegos(
      [
        { coord: "D-2026-04-21", grain: "day", dirty_since: 1745280000, content_len: 0 },
        { coord: "W-2026-04-19", grain: "week", dirty_since: 1745280000, content_len: 0 },
      ],
      1745280100,
    );
    expect(out).toContain("2 dirty legos");
  });
  it("empty message when 0 rows", () => {
    const out = prettyDirtyLegos([], 1745280100);
    expect(out).toContain("no dirty legos");
  });
});

describe("fmt.ts:truncateActor", () => {
  it("truncates strings longer than max with an ellipsis", () => {
    expect(truncateActor("abcdefghij", 5)).toBe("abcd…");
  });

  it("returns short strings unchanged", () => {
    expect(truncateActor("short", 16)).toBe("short");
  });

  it("uses default max of 16", () => {
    const s = "a".repeat(20);
    const t = truncateActor(s);
    expect(t.length).toBe(16);
    expect(t.endsWith("…")).toBe(true);
  });

  it("reduces emails to their local-part", () => {
    expect(truncateActor("someone@example.com")).toBe("someone");
  });
});
