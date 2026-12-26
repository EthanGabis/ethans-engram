import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, insertEvent, getRawEvents, getEventByShortId, mapRawEventRow } from "../../src/db/index";
import type { Event } from "../../src/types";

const BASE_TS = 1745000000;

describe("raw_events.active column", () => {
  it("fresh DB has active column on raw_events", () => {
    const db = openDb(":memory:");
    const cols = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toContain("active");
    // Index also present.
    const idx = db
      .query(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_raw_events_active'`)
      .get() as { name: string } | undefined;
    expect(idx?.name).toBe("idx_raw_events_active");
  });

  it("ALTER migration adds active to legacy DB without it; existing rows have NULL", () => {
    // Build a DB by hand WITHOUT the active column to simulate a pre-Phase-8 DB.
    const db = new Database(":memory:", { create: true });
    db.exec(`
      CREATE TABLE raw_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        natural_id TEXT,
        references_json TEXT
      );
      CREATE TABLE event_subjects (
        event_id INTEGER NOT NULL,
        subject_id TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_role TEXT NOT NULL
      );
    `);
    db.query(
      `INSERT INTO raw_events (ts, source, type, payload, natural_id) VALUES (?, ?, ?, ?, ?)`,
    ).run(BASE_TS, "claude", "user_said", JSON.stringify({ text: "legacy" }), "legacy-1");

    // Pre-state: no active column.
    const colsBefore = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
    expect(colsBefore.some((c) => c.name === "active")).toBe(false);

    // Mimic openDb's migration shape exactly. (We can't easily call openDb on
    // this in-memory handle since openDb makes its own Database; replicate the
    // migration block here.)
    const cols = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "active")) {
      db.exec(`ALTER TABLE raw_events ADD COLUMN active INTEGER`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_events_active ON raw_events(active)`);
    }

    const colsAfter = db.query(`PRAGMA table_info(raw_events)`).all() as Array<{ name: string }>;
    expect(colsAfter.some((c) => c.name === "active")).toBe(true);

    // Existing row's active should be NULL.
    const row = db.query(`SELECT active FROM raw_events WHERE natural_id = ?`).get("legacy-1") as
      | { active: number | null }
      | undefined;
    expect(row).toBeTruthy();
    expect(row!.active).toBeNull();

    // mapRawEventRow translates NULL → undefined.
    const fullRow = db.query(`SELECT * FROM raw_events WHERE natural_id = ?`).get("legacy-1") as any;
    const mapped = mapRawEventRow(db, fullRow);
    expect(mapped.active).toBeUndefined();
  });

  it("insertEvent persists active=true → 1, active=false → 0, undefined → NULL", () => {
    const db = openDb(":memory:");

    const evActive: Event = {
      ts: BASE_TS,
      active: true,
      source: "claude",
      type: "user_said",
      payload: { uuid: "u-active", text: "active" },
      subjects: [],
    };
    const evPassive: Event = {
      ts: BASE_TS + 1,
      active: false,
      source: "gmail",
      type: "email_received",
      payload: { message_id: "m-passive", subject: "passive" },
      subjects: [],
    };
    const evUntagged: Event = {
      ts: BASE_TS + 2,
      source: "git",
      type: "commit_pushed",
      payload: { sha: "sha-untagged", message: "untagged" },
      subjects: [],
    };

    insertEvent(db, evActive);
    insertEvent(db, evPassive);
    insertEvent(db, evUntagged);

    const aRow = db
      .query(`SELECT active FROM raw_events WHERE natural_id = ?`)
      .get("u-active") as { active: number | null };
    expect(aRow.active).toBe(1);

    const pRow = db
      .query(`SELECT active FROM raw_events WHERE natural_id = ?`)
      .get("m-passive") as { active: number | null };
    expect(pRow.active).toBe(0);

    const uRow = db
      .query(`SELECT active FROM raw_events WHERE natural_id = ?`)
      .get("sha-untagged") as { active: number | null };
    expect(uRow.active).toBeNull();

    // mapRawEventRow round-trips them as boolean | undefined.
    const got = getRawEvents(db, { since: BASE_TS - 1, until: BASE_TS + 10, asc: true });
    const byNid = new Map(got.map((r) => [r.natural_id, r]));
    expect(byNid.get("u-active")?.active).toBe(true);
    expect(byNid.get("m-passive")?.active).toBe(false);
    expect(byNid.get("sha-untagged")?.active).toBeUndefined();

    // getEventByShortId should also surface active correctly.
    const byShortActive = getEventByShortId(db, `e${byNid.get("u-active")!.id.toString(36)}`);
    expect(byShortActive?.active).toBe(true);
    const byShortUntagged = getEventByShortId(db, `e${byNid.get("sha-untagged")!.id.toString(36)}`);
    expect(byShortUntagged?.active).toBeUndefined();
  });
});
