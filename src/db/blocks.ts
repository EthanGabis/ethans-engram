// Block persistence helpers — Stage 2 storage layer.
// Decision 9.3 — sentences_json is TEXT (not SQLite JSON1).

import type { Database } from "bun:sqlite";
import { nowSeconds } from "../clock";
import type { Block, BlockState } from "../types";

export function upsertBlock(db: Database, block: Block): void {
  db.query(
    `INSERT INTO blocks (coord, grain, source, scope_key, start_ts, end_ts, state, voice, event_ids, summary, sentences_json, updated_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(coord) DO UPDATE SET
       grain          = excluded.grain,
       source         = excluded.source,
       scope_key      = excluded.scope_key,
       start_ts       = excluded.start_ts,
       end_ts         = excluded.end_ts,
       state          = excluded.state,
       voice          = excluded.voice,
       event_ids      = excluded.event_ids,
       summary        = excluded.summary,
       sentences_json = excluded.sentences_json,
       updated_ts     = excluded.updated_ts`,
  ).run(
    block.coord,
    block.grain,
    block.source,
    block.scope_key,
    block.start_ts,
    block.end_ts,
    block.state,
    block.voice,
    JSON.stringify(block.event_ids),
    block.summary,
    JSON.stringify(block.sentences),
    nowSeconds(),
  );
}

export function getBlock(db: Database, coord: string): Block | undefined {
  const row = db.query(`SELECT * FROM blocks WHERE coord = ?`).get(coord) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return parseBlockRow(row);
}

export function parseBlockRow(row: any): Block {
  return {
    coord: String(row.coord),
    grain: String(row.grain) as Block['grain'],
    source: row.source === null ? null : String(row.source),
    scope_key: row.scope_key === null ? null : String(row.scope_key),
    start_ts: Number(row.start_ts),
    end_ts: Number(row.end_ts),
    state: String(row.state) as BlockState,
    voice: String(row.voice) as Block['voice'],
    event_ids: JSON.parse(String(row.event_ids ?? "[]")) as number[],
    summary: String(row.summary ?? ""),
    sentences: JSON.parse(String(row.sentences_json ?? "[]")) as Block['sentences'],
    updated_ts: Number(row.updated_ts ?? 0),
  };
}

export function getBlocksByGrain(db: Database, grain: Block['grain']): Block[] {
  const rows = db.query(`SELECT * FROM blocks WHERE grain = ? ORDER BY start_ts ASC`).all(grain) as any[];
  return rows.map(parseBlockRow);
}

export function getBlocksByState(db: Database, state: BlockState): Block[] {
  const rows = db.query(`SELECT * FROM blocks WHERE state = ? ORDER BY start_ts ASC`).all(state) as any[];
  return rows.map(parseBlockRow);
}

export function deleteBlock(db: Database, coord: string): void {
  db.query(`DELETE FROM blocks WHERE coord = ?`).run(coord);
}
