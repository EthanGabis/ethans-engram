// V7 schema additions: parent_coord column + legos_by_parent_coord partial index.
//
// Verifies that:
//   - applyV7Schema produces a legos table with a nullable parent_coord column
//   - the legos_by_parent_coord partial index exists and is keyed correctly
//   - the V6_SCHEMA / applyV6Schema aliases produce schemas equivalent to V7
//
// Style mirrors tests/orchestrator/bootstrap.test.ts (in-memory DB, PRAGMA-based
// introspection, no external fixtures).

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import {
  applyV6Schema,
  applyV7Schema,
  V6_SCHEMA,
  V7_SCHEMA,
} from "../../src/orchestrator/schema";

type PragmaColumn = {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

type PragmaIndexListRow = {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
};

type PragmaIndexInfoRow = {
  seqno: number;
  cid: number;
  name: string;
};

type SqliteMasterRow = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
};

describe("V7_SCHEMA — parent_coord column", () => {
  it("legos.parent_coord exists with type TEXT", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    const cols = db.query(`PRAGMA table_info(legos)`).all() as PragmaColumn[];
    const parentCoord = cols.find((c) => c.name === "parent_coord");
    expect(parentCoord).toBeDefined();
    expect(parentCoord!.type).toBe("TEXT");
  });

  it("legos.parent_coord is nullable with no default", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    const cols = db.query(`PRAGMA table_info(legos)`).all() as PragmaColumn[];
    const parentCoord = cols.find((c) => c.name === "parent_coord")!;
    // notnull=0 means the column is NULLable.
    expect(parentCoord.notnull).toBe(0);
    // No DEFAULT clause was emitted.
    expect(parentCoord.dflt_value).toBeNull();
    // Not part of the primary key.
    expect(parentCoord.pk).toBe(0);
  });

  it("rows can be inserted without specifying parent_coord (defaults to NULL)", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    db.exec(`
      INSERT INTO legos (coord, grain, start_ts, end_ts, state, updated_ts)
      VALUES ('A-2026-05-15T18:04:32', 'atom', 0, 0, 'pending', 0)
    `);
    const row = db
      .query(`SELECT parent_coord FROM legos WHERE coord = ?`)
      .get("A-2026-05-15T18:04:32") as { parent_coord: string | null };
    expect(row.parent_coord).toBeNull();
  });

  it("rows can be inserted with an explicit parent_coord", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    db.exec(`
      INSERT INTO legos (coord, grain, start_ts, end_ts, state, parent_coord, updated_ts)
      VALUES ('A-2026-05-15T18:04:32', 'atom', 0, 0, 'pending', 'S-2026-05-15T18:00:00', 0)
    `);
    const row = db
      .query(`SELECT parent_coord FROM legos WHERE coord = ?`)
      .get("A-2026-05-15T18:04:32") as { parent_coord: string };
    expect(row.parent_coord).toBe("S-2026-05-15T18:00:00");
  });
});

describe("V7_SCHEMA — legos_by_parent_coord index", () => {
  it("index exists on legos", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    const indexes = db
      .query(`PRAGMA index_list(legos)`)
      .all() as PragmaIndexListRow[];
    const target = indexes.find((i) => i.name === "legos_by_parent_coord");
    expect(target).toBeDefined();
  });

  it("index is partial (WHERE parent_coord IS NOT NULL)", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    const indexes = db
      .query(`PRAGMA index_list(legos)`)
      .all() as PragmaIndexListRow[];
    const target = indexes.find((i) => i.name === "legos_by_parent_coord")!;
    // partial=1 confirms the WHERE clause was honored.
    expect(target.partial).toBe(1);

    // Cross-check by inspecting the CREATE INDEX SQL.
    const master = db
      .query(
        `SELECT sql FROM sqlite_master WHERE type='index' AND name='legos_by_parent_coord'`,
      )
      .get() as { sql: string };
    expect(master.sql).toContain("WHERE parent_coord IS NOT NULL");
  });

  it("index is keyed on (parent_coord, start_ts) in that order", () => {
    const db = new Database(":memory:");
    applyV7Schema(db);
    const info = db
      .query(`PRAGMA index_info(legos_by_parent_coord)`)
      .all() as PragmaIndexInfoRow[];
    expect(info.map((r) => r.name)).toEqual(["parent_coord", "start_ts"]);
  });
});

describe("V6_SCHEMA / applyV6Schema — backward-compat aliases", () => {
  it("V6_SCHEMA is the same string as V7_SCHEMA (alias re-export)", () => {
    expect(V6_SCHEMA).toBe(V7_SCHEMA);
  });

  it("applyV6Schema on a fresh DB does not throw", () => {
    const db = new Database(":memory:");
    expect(() => applyV6Schema(db)).not.toThrow();
  });

  it("applyV6Schema and applyV7Schema produce identical sqlite_master rows", () => {
    const dbV6 = new Database(":memory:");
    const dbV7 = new Database(":memory:");
    applyV6Schema(dbV6);
    applyV7Schema(dbV7);

    const rowsV6 = dbV6
      .query(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%'
         ORDER BY type, name`,
      )
      .all() as SqliteMasterRow[];
    const rowsV7 = dbV7
      .query(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%'
         ORDER BY type, name`,
      )
      .all() as SqliteMasterRow[];

    expect(rowsV6).toEqual(rowsV7);
  });

  it("applyV6Schema yields the parent_coord column (v6 callers transparently get v7)", () => {
    const db = new Database(":memory:");
    applyV6Schema(db);
    const cols = db.query(`PRAGMA table_info(legos)`).all() as PragmaColumn[];
    expect(cols.map((c) => c.name)).toContain("parent_coord");
  });
});
