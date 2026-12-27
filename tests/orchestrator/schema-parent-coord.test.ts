// The parent_coord column and its partial index legos_by_parent_coord.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { applyOrchestratorSchema } from "../../src/orchestrator/schema";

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

describe("orchestrator schema: parent_coord column", () => {
  it("legos.parent_coord exists with type TEXT", () => {
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);
    const cols = db.query(`PRAGMA table_info(legos)`).all() as PragmaColumn[];
    const parentCoord = cols.find((c) => c.name === "parent_coord");
    expect(parentCoord).toBeDefined();
    expect(parentCoord!.type).toBe("TEXT");
  });

  it("legos.parent_coord is nullable with no default", () => {
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);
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
    applyOrchestratorSchema(db);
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
    applyOrchestratorSchema(db);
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

describe("orchestrator schema: legos_by_parent_coord index", () => {
  it("index exists on legos", () => {
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);
    const indexes = db
      .query(`PRAGMA index_list(legos)`)
      .all() as PragmaIndexListRow[];
    const target = indexes.find((i) => i.name === "legos_by_parent_coord");
    expect(target).toBeDefined();
  });

  it("index is partial (WHERE parent_coord IS NOT NULL)", () => {
    const db = new Database(":memory:");
    applyOrchestratorSchema(db);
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
    applyOrchestratorSchema(db);
    const info = db
      .query(`PRAGMA index_info(legos_by_parent_coord)`)
      .all() as PragmaIndexInfoRow[];
    expect(info.map((r) => r.name)).toEqual(["parent_coord", "start_ts"]);
  });
});
