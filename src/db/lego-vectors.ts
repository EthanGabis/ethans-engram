// src/db/lego-vectors.ts — auxiliary store for heatfind's per-lego embedding + baseline fingerprint.
//
// LAZY-created (NOT in schema.sql), like the `notes` table: only the WRITE path (the index-build / drain) ever creates it, so a
// plain read never mutates prod's schema. Columns: coord PK (FK-style to legos.coord), vec (doc-mode float32[dim] BLOB), qvec
// (query-mode float32[dim] BLOB — needed only by the DRAIN to calibrate new nodes against existing memory, NEVER loaded at query
// time), base (the serialized Baseline fingerprint = top-M + μ/σ/n), dim, src_hash (summary hash → detect stale vectors).
//
// Storage is LINEAR (~M floats/node) and a single-row upsert per lego (fits the narration/drain loop). QUERY-time loads vec+base
// ONLY (loadAllVectors) — the qvec saving the reviewer asked for; the drain loads qvec separately (loadQvecs), rarely.

import type { Database } from "bun:sqlite";
import { serializeBaseline, deserializeBaseline, type Baseline } from "../heatfind/baseline.ts";

const f32 = (v: Float32Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const toF32 = (b: Uint8Array): Float32Array => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); // copy → aligned

export function ensureVectorsTable(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS lego_vectors (
    coord    TEXT PRIMARY KEY,
    vec      BLOB NOT NULL,
    qvec     BLOB NOT NULL,
    base     BLOB NOT NULL,
    dim      INTEGER NOT NULL,
    src_hash TEXT NOT NULL
  )`);
}

export function vectorsTableExists(db: Database): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='lego_vectors'`).get();
}

export function srcHash(summary: string): string { return String(Bun.hash(summary)); }

export function upsertVector(db: Database, v: { coord: string; vec: Float32Array; qvec: Float32Array; baseline: Baseline; dim: number; srcHash: string }): void {
  ensureVectorsTable(db);
  db.query(`INSERT INTO lego_vectors (coord, vec, qvec, base, dim, src_hash) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(coord) DO UPDATE SET vec=excluded.vec, qvec=excluded.qvec, base=excluded.base, dim=excluded.dim, src_hash=excluded.src_hash`)
    .run(v.coord, f32(v.vec), f32(v.qvec), serializeBaseline(v.baseline), v.dim, v.srcHash);
}

export type LoadedVector = { vec: Float32Array; baseline: Baseline; dim: number };
export function loadAllVectors(db: Database): Map<string, LoadedVector> {
  const out = new Map<string, LoadedVector>();
  if (!vectorsTableExists(db)) return out;
  for (const r of db.query(`SELECT coord, vec, base, dim FROM lego_vectors`).all() as { coord: string; vec: Uint8Array; base: Uint8Array; dim: number }[]) {
    out.set(r.coord, { vec: toF32(r.vec), baseline: deserializeBaseline(r.base), dim: r.dim });
  }
  return out;
}

// query-mode vectors + day keys — DRAIN ONLY (to fold/calibrate new nodes). Never on the query hot path.
export function loadQvecs(db: Database): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (!vectorsTableExists(db)) return out;
  for (const r of db.query(`SELECT coord, qvec FROM lego_vectors`).all() as { coord: string; qvec: Uint8Array }[]) out.set(r.coord, toF32(r.qvec));
  return out;
}

export function vectorCount(db: Database): number {
  if (!vectorsTableExists(db)) return 0;
  return (db.query(`SELECT COUNT(*) AS n FROM lego_vectors`).get() as { n: number }).n;
}

// done+summary legos whose stored vector is MISSING or STALE (summary hash changed) — the work list for the drain.
// The drain keys on the BARE coord and embeds summary-only; a SECTION-GRAIN index (build-index.ts ENGRAM_CHUNK_MAX)
// stores `<coord>#i` chunk vectors and no bare-coord row, so without the `NOT EXISTS … #0` guard every chunked atom
// would read stale and the drain would upsert a polluting summary-only bare-coord vector that query.ts then folds
// into the chunk pool. The guard skips any atom that already has chunk vectors (the full rebuild owns those). It is
// a no-op on a normal index — prod coords never contain '#', so `<coord>#0` matches nothing.
export function staleOrMissing(db: Database): { coord: string; summary: string }[] {
  const tableThere = vectorsTableExists(db);
  const rows = db.query(
    tableThere
      ? `SELECT l.coord AS coord, l.summary AS summary, v.src_hash AS stored FROM legos l LEFT JOIN lego_vectors v ON v.coord = l.coord
         WHERE l.state='done' AND length(COALESCE(l.summary,''))>0
           AND NOT EXISTS (SELECT 1 FROM lego_vectors cv WHERE cv.coord = l.coord || '#0')`
      : `SELECT l.coord AS coord, l.summary AS summary, NULL AS stored FROM legos l WHERE l.state='done' AND length(COALESCE(l.summary,''))>0`,
  ).all() as { coord: string; summary: string; stored: string | null }[];
  return rows.filter((r) => srcHash(r.summary) !== r.stored).map((r) => ({ coord: r.coord, summary: r.summary }));
}
