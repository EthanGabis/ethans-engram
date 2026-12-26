// src/heatfind/drain-vectors.ts — CONTINUOUS, incremental maintenance of the heatfind index (no full rebuild).
//
// Each call embeds only the legos whose vector is MISSING or STALE (staleOrMissing — a write-path-agnostic scan that catches
// self-persisted atoms, drainer day/week legos, and walkCluster sessions alike, in live AND catchup). For each such node it:
//   1. builds its OWN baseline against existing memory (cos(qvec_m, doc_n), same-day excluded), and
//   2. FOLDS it into existing nodes' baselines via streaming insert(),
// then upserts the new node + every touched existing node. The work list is small (a few new legos), so this is cheap even at
// scale — O(|new| × |corpus|) dot products, no N². Embedding is OUT of the narration transaction (an Ollama hiccup can't break it).
//
// KNOWN LIMITATION (reviewer L2): a CHANGED summary rebuilds its own baseline + folds in its new contribution, but its OLD
// contribution lingers in others' sketches (top-M can't remove) until a periodic full build-index. Acceptable for a min-p heatmap.

import type { Database } from "bun:sqlite";
import { embed as realEmbed } from "./embed.ts";
import { dayCoord } from "../grouper/day.ts";
import { buildBaseline, insert, type Baseline } from "./baseline.ts";
import { staleOrMissing, loadAllVectors, loadQvecs, upsertVector, srcHash, vectorsTableExists } from "../db/lego-vectors.ts";

const cos = (a: Float32Array, b: Float32Array): number => {
  let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return d / ((Math.sqrt(na) || 1e-9) * (Math.sqrt(nb) || 1e-9));
};

export type DrainOpts = {
  embed?: (texts: string[], kind: "query" | "doc") => Promise<number[][]>;
  dayOf?: (ts: number) => string;
  batch?: number;
  max?: number; // cap legos embedded per call (keeps a single tick bounded)
};

async function embedBatched(texts: string[], kind: "query" | "doc", embed: NonNullable<DrainOpts["embed"]>, batch: number): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += batch) for (const v of await embed(texts.slice(i, i + batch), kind)) out.push(v);
  return out;
}

export async function drainVectors(db: Database, opts: DrainOpts = {}): Promise<{ embedded: number; updated: number }> {
  const embed = opts.embed ?? realEmbed, dayOf = opts.dayOf ?? dayCoord, batch = opts.batch ?? 64;
  let work = staleOrMissing(db);
  if (opts.max) work = work.slice(0, opts.max);
  if (work.length === 0) return { embedded: 0, updated: 0 };

  const dayByCoord = new Map<string, string>();
  for (const r of db.query(`SELECT coord, start_ts FROM legos WHERE state='done'`).all() as { coord: string; start_ts: number }[]) dayByCoord.set(r.coord, dayOf(r.start_ts));
  const existing = loadAllVectors(db);
  const existingQ = loadQvecs(db);
  const existingHash = new Map<string, string>();
  if (vectorsTableExists(db)) for (const r of db.query(`SELECT coord, src_hash FROM lego_vectors`).all() as { coord: string; src_hash: string }[]) existingHash.set(r.coord, r.src_hash);

  const texts = work.map((w) => w.summary.slice(0, 6000));
  const docs = await embedBatched(texts, "doc", embed, batch);
  const qs = await embedBatched(texts, "query", embed, batch);
  const dim = docs[0]!.length;
  // guard: if the embedder's output dim changed since the corpus was built (a model swap), the cross-dim cosine
  // fold below reads past array ends → NaN, silently poisoning existing baselines until a full rebuild. Abort
  // instead (the daemon seam try/catch logs + skips this tick); a full build-index re-embeds the corpus at one dim.
  if (existing.size > 0) {
    const corpusDim = existing.values().next().value!.dim;
    if (corpusDim !== dim) throw new Error(`heatfind drain: embedder dim changed (corpus=${corpusDim}, new=${dim}) — drop lego_vectors and run a full build-index`);
  }
  const newDoc = docs.map((d) => Float32Array.from(d));
  const newQ = qs.map((q) => Float32Array.from(q));
  const newDay = work.map((w) => dayByCoord.get(w.coord) ?? "");

  // 1) each new node's baseline = cos(qvec_x, doc_new) over existing ∪ new, same-day excluded
  const newBaselines: Baseline[] = work.map((_w, n) => {
    const vals: number[] = [];
    for (const [coord, qv] of existingQ) { if (dayByCoord.get(coord) === newDay[n]) continue; vals.push(cos(qv, newDoc[n]!)); }
    for (let m = 0; m < work.length; m++) { if (m === n || newDay[m] === newDay[n]) continue; vals.push(cos(newQ[m]!, newDoc[n]!)); }
    return buildBaseline(vals);
  });

  // 2) fold each new node INTO existing baselines (streaming insert), tracking which changed
  const touched = new Set<string>();
  for (const [coord, ex] of existing) {
    const cday = dayByCoord.get(coord);
    for (let n = 0; n < work.length; n++) { if (newDay[n] === cday) continue; insert(ex.baseline, cos(newQ[n]!, ex.vec)); touched.add(coord); }
  }

  // 3) upsert new nodes + touched existing (existing keep their vec/qvec/src_hash, only the baseline changed)
  for (let n = 0; n < work.length; n++) upsertVector(db, { coord: work[n]!.coord, vec: newDoc[n]!, qvec: newQ[n]!, baseline: newBaselines[n]!, dim, srcHash: srcHash(work[n]!.summary) });
  for (const coord of touched) upsertVector(db, { coord, vec: existing.get(coord)!.vec, qvec: existingQ.get(coord)!, baseline: existing.get(coord)!.baseline, dim: existing.get(coord)!.dim, srcHash: existingHash.get(coord)! });

  return { embedded: work.length, updated: touched.size };
}
