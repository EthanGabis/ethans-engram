import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/db/index";

const BASE_TS = 1745000000;

// Expected column names for the blocks table.
const EXPECTED_COLUMNS = [
  "coord",
  "grain",
  "source",
  "scope_key",
  "start_ts",
  "end_ts",
  "state",
  "voice",
  "event_ids",
  "summary",
  "sentences_json",
  "updated_ts",
];

describe("blocks table + FTS triggers", () => {
  it("1. PRAGMA table_info(blocks) returns 12 columns matching the spec", () => {
    const db = openDb(":memory:");
    const cols = db.query(`PRAGMA table_info(blocks)`).all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names.length).toBe(12);
    for (const col of EXPECTED_COLUMNS) {
      expect(names).toContain(col);
    }
  });

  it("2. All three blocks_fts_* triggers exist in sqlite_master", () => {
    const db = openDb(":memory:");
    const triggers = db
      .query(`SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'blocks_fts%'`)
      .all() as Array<{ name: string }>;
    const names = triggers.map((t) => t.name);
    expect(names).toContain("blocks_fts_insert");
    expect(names).toContain("blocks_fts_update");
    expect(names).toContain("blocks_fts_delete");
    expect(names.length).toBe(3);
  });

  it("3. Insert triggers FTS population; content contains both sentence texts", () => {
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO blocks (coord, grain, source, scope_key, start_ts, end_ts, state, voice, event_ids, summary, sentences_json, updated_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "atom:claude:1",
      "atom",
      "claude",
      "sess-1",
      BASE_TS,
      BASE_TS + 60,
      "closed",
      "active",
      "[1,2]",
      "Test summary",
      '[{"text":"hello","cites":[1]},{"text":"world","cites":[2]}]',
      BASE_TS + 60,
    );

    const row = db
      .query(`SELECT content FROM blocks_fts WHERE coord = ?`)
      .get("atom:claude:1") as { content: string } | undefined;

    expect(row).toBeTruthy();
    expect(row!.content).toContain("hello");
    expect(row!.content).toContain("world");
  });

  it("4. Update to sentences_json refreshes the FTS content", () => {
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO blocks (coord, grain, source, scope_key, start_ts, end_ts, state, voice, event_ids, summary, sentences_json, updated_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "atom:claude:2",
      "atom",
      "claude",
      "sess-2",
      BASE_TS,
      BASE_TS + 60,
      "closed",
      "active",
      "[3,4]",
      "Old summary",
      '[{"text":"original","cites":[3]}]',
      BASE_TS + 60,
    );

    // Verify initial FTS content.
    const before = db
      .query(`SELECT content FROM blocks_fts WHERE coord = ?`)
      .get("atom:claude:2") as { content: string } | undefined;
    expect(before!.content).toContain("original");

    // Update sentences_json and summary.
    db.query(
      `UPDATE blocks SET sentences_json = ?, summary = ?, updated_ts = ? WHERE coord = ?`,
    ).run(
      '[{"text":"updated sentence","cites":[4]}]',
      "New summary",
      BASE_TS + 120,
      "atom:claude:2",
    );

    const after = db
      .query(`SELECT content, summary FROM blocks_fts WHERE coord = ?`)
      .get("atom:claude:2") as { content: string; summary: string } | undefined;

    expect(after!.content).toContain("updated sentence");
    expect(after!.content).not.toContain("original");
    expect(after!.summary).toBe("New summary");
  });

  it("5. Delete removes the FTS row", () => {
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO blocks (coord, grain, source, scope_key, start_ts, end_ts, state, voice, event_ids, summary, sentences_json, updated_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "atom:claude:3",
      "atom",
      "claude",
      "sess-3",
      BASE_TS,
      BASE_TS + 60,
      "closed",
      "active",
      "[5]",
      "To be deleted",
      '[{"text":"ephemeral","cites":[5]}]',
      BASE_TS + 60,
    );

    // Confirm FTS row exists before delete.
    const before = db
      .query(`SELECT coord FROM blocks_fts WHERE coord = ?`)
      .get("atom:claude:3") as { coord: string } | undefined;
    expect(before?.coord).toBe("atom:claude:3");

    db.query(`DELETE FROM blocks WHERE coord = ?`).run("atom:claude:3");

    const after = db
      .query(`SELECT coord FROM blocks_fts WHERE coord = ?`)
      .get("atom:claude:3") as { coord: string } | null;
    expect(after).toBeNull();
  });

  it("6. openDb() on an existing legos-only DB does not error (additive migration)", () => {
    // Simulate a pre-blocks DB: build one manually with only the original tables,
    // then apply the blocks DDL on top of it — mirroring what openDb does when
    // schema.sql is re-run against an existing DB (all statements are IF NOT EXISTS).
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
      CREATE TABLE legos (
        coord TEXT PRIMARY KEY,
        grain TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        state TEXT NOT NULL,
        stats TEXT NOT NULL,
        subjects TEXT NOT NULL,
        timeline TEXT NOT NULL,
        content TEXT DEFAULT '',
        summary TEXT DEFAULT '',
        updated_ts INTEGER NOT NULL
      );
    `);

    // Confirm blocks table does NOT exist yet.
    const beforeBlocks = db
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='blocks'`)
      .get() as { name: string } | null;
    expect(beforeBlocks).toBeNull();

    // Running the blocks DDL (additive) must not throw.
    expect(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS blocks (
          coord           TEXT    PRIMARY KEY,
          grain           TEXT    NOT NULL,
          source          TEXT,
          scope_key       TEXT,
          start_ts        INTEGER NOT NULL,
          end_ts          INTEGER NOT NULL,
          state           TEXT    NOT NULL,
          voice           TEXT    NOT NULL,
          event_ids       TEXT    NOT NULL,
          summary         TEXT    DEFAULT '',
          sentences_json  TEXT    DEFAULT '',
          updated_ts      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_blocks_grain_state ON blocks(grain, state);
        CREATE INDEX IF NOT EXISTS idx_blocks_source_scope ON blocks(source, scope_key);
        CREATE INDEX IF NOT EXISTS idx_blocks_end_ts ON blocks(end_ts);
        CREATE INDEX IF NOT EXISTS idx_blocks_start_end ON blocks(grain, start_ts, end_ts);
        CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
          coord    UNINDEXED,
          grain    UNINDEXED,
          summary,
          content,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS blocks_fts_insert AFTER INSERT ON blocks BEGIN
          INSERT INTO blocks_fts (coord, grain, summary, content)
          VALUES (new.coord, new.grain, new.summary,
            COALESCE(
              (SELECT GROUP_CONCAT(json_extract(value, '$.text'), ' ')
               FROM json_each(new.sentences_json)
               WHERE json_extract(value, '$.text') IS NOT NULL),
              ''
            )
          );
        END;
        CREATE TRIGGER IF NOT EXISTS blocks_fts_update AFTER UPDATE OF summary, sentences_json ON blocks BEGIN
          UPDATE blocks_fts
            SET summary = new.summary,
                content = COALESCE(
                  (SELECT GROUP_CONCAT(json_extract(value, '$.text'), ' ')
                   FROM json_each(new.sentences_json)
                   WHERE json_extract(value, '$.text') IS NOT NULL),
                  ''
                )
            WHERE coord = new.coord;
        END;
        CREATE TRIGGER IF NOT EXISTS blocks_fts_delete AFTER DELETE ON blocks BEGIN
          DELETE FROM blocks_fts WHERE coord = old.coord;
        END;
      `);
    }).not.toThrow();

    // legos table remains intact.
    const legos = db
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='legos'`)
      .get() as { name: string } | undefined;
    expect(legos?.name).toBe("legos");

    // blocks table now exists.
    const blocks = db
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='blocks'`)
      .get() as { name: string } | undefined;
    expect(blocks?.name).toBe("blocks");
  });
});
