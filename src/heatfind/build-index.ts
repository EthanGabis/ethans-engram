// src/heatfind/build-index.ts — the one-time / full (re)build of the heatfind index into lego_vectors.
//
// For every done+summary lego: embed its summary in DOC mode (the stored vector, scored against the query at search time) and in
// QUERY mode (transient — used only to build other nodes' baselines). Then each node's baseline = { cos(query_m, doc_n) : day(m) ≠
// day(n) } → buildBaseline (top-M + μ/σ). upsert {vec=doc, baseline, src_hash}. The N×N baseline pass is the ~1-min compute at 5k
// (the scaling cliff to revisit at ~30k). The incremental, continuous maintenance is the DRAIN (drain-vectors.ts), not this.
//
// embed/dayOf are injectable → tests run without Ollama or a timezone; the lead build passes the real ones.

import type { Database } from "bun:sqlite";
import { embed as realEmbed } from "./embed.ts";
import { dayCoord } from "../grouper/day.ts";
import { buildBaseline } from "./baseline.ts";
import { chunkText } from "./chunk.ts";
import { upsertVector, srcHash } from "../db/lego-vectors.ts";

export type BuildOpts = {
  embed?: (texts: string[], kind: "query" | "doc") => Promise<number[][]>;
  dayOf?: (ts: number) => string;
  batch?: number;
  onProgress?: (done: number, total: number) => void;
};

async function embedAll(texts: string[], kind: "query" | "doc", embed: NonNullable<BuildOpts["embed"]>, batch: number): Promise<{ flat: Float32Array; dim: number }> {
  const vecs: number[][] = [];
  for (let i = 0; i < texts.length; i += batch) for (const v of await embed(texts.slice(i, i + batch), kind)) vecs.push(v);
  const dim = vecs[0]?.length ?? 0;
  const flat = new Float32Array(vecs.length * dim);
  vecs.forEach((v, i) => flat.set(v, i * dim));
  return { flat, dim };
}

export async function buildIndex(db: Database, opts: BuildOpts = {}): Promise<{ count: number; dim: number }> {
  const embed = opts.embed ?? realEmbed, dayOf = opts.dayOf ?? dayCoord, batch = opts.batch ?? 64;
  const rows = db.query(`SELECT coord, grain, summary, COALESCE(content,'') AS content, start_ts FROM legos WHERE state='done' AND length(COALESCE(summary,''))>0 ORDER BY start_ts`).all() as { coord: string; grain: string; summary: string; content: string; start_ts: number }[];
  if (rows.length === 0) return { count: 0, dim: 0 };
  // ATOMS embed summary + verbatim CONTENT (the search signal that sits below the generic atom summary — e.g. the dish names a
  // "confirming dinner readiness" summary drops); session/day/week stay summary-only (their content is just the children's
  // summaries, already embedded as those nodes). srcHash stays summary-based (below) so this never mass-invalidates an existing
  // index — only a full (re)build applies the new text.
  // Atom embedding-input cap. Default 6000 (prod-safe); env ENGRAM_EMBED_CAP raises it for a full
  // rebuild after a cap-lifted re-narration so the now-full atom content is fully vectorized (the
  // embedder window is 40960 tokens, and atoms are bounded by MAX_ATOM_PAYLOAD=50K, so a 50K cap fits
  // with room to spare). Non-atoms embed summary-only, which is short, so the cap never bites them.
  const EMBED_CAP = Number(process.env.ENGRAM_EMBED_CAP) || 6000;
  // SECTION-GRAIN (env ENGRAM_CHUNK_MAX>0): split each atom's full CONTENT into size-bounded chunks, each its OWN vector keyed
  // coord#idx with embed text = summary+chunk (the summary signal rides every chunk). Small inputs embed reliably (no Ollama
  // melt), nothing is truncated, and each chunk ranks on its own words (no dilution). query.ts pools coord#idx → atom by min-p.
  // srcHash stays the atom's SUMMARY hash (drain's staleOrMissing keys on it) so OFF is byte-identical and the prod drain never
  // mass-invalidates. OFF (default 0) → one unit per node at the bare coord = the pre-chunk build exactly. On a CHUNKED index,
  // drain's staleOrMissing skips chunked atoms (its `#0` guard, lego-vectors.ts) so a live daemon can't pollute the chunk pool.
  const CHUNK_MAX = Number(process.env.ENGRAM_CHUNK_MAX) || 0;
  type Unit = { coord: string; sum: string; day: string; text: string };
  const units: Unit[] = [];
  for (const r of rows) {
    const day = dayOf(r.start_ts);
    if (CHUNK_MAX > 0 && r.grain === "atom" && r.content)
      chunkText(r.content, CHUNK_MAX).forEach((c, i) => units.push({ coord: `${r.coord}#${i}`, sum: r.summary, day, text: `${r.summary}\n${c}`.slice(0, EMBED_CAP) }));
    else units.push({ coord: r.coord, sum: r.summary, day, text: (r.grain === "atom" && r.content ? `${r.summary}\n${r.content}` : r.summary).slice(0, EMBED_CAP) });
  }
  const N = units.length;
  const texts = units.map((u) => u.text);
  const doc = await embedAll(texts, "doc", embed, batch);
  const qry = await embedAll(texts, "query", embed, batch);
  const dim = doc.dim;
  const dn = new Float64Array(N), qn = new Float64Array(N), day = units.map((u) => u.day);
  for (let i = 0; i < N; i++) { let ds = 0, qs = 0; const o = i * dim; for (let k = 0; k < dim; k++) { ds += doc.flat[o + k]! ** 2; qs += qry.flat[o + k]! ** 2; } dn[i] = Math.sqrt(ds) || 1e-9; qn[i] = Math.sqrt(qs) || 1e-9; }
  const nul = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    const on = n * dim, dnn = dn[n]!, dn_day = day[n]!;
    let len = 0;
    for (let m = 0; m < N; m++) { if (day[m] === dn_day) continue; let d = 0; const om = m * dim; for (let k = 0; k < dim; k++) d += qry.flat[om + k]! * doc.flat[on + k]!; nul[len++] = d / (qn[m]! * dnn); }
    const baseline = buildBaseline(nul.subarray(0, len));
    const vec = new Float32Array(dim), qvec = new Float32Array(dim);
    for (let k = 0; k < dim; k++) { vec[k] = doc.flat[on + k]!; qvec[k] = qry.flat[on + k]!; }
    upsertVector(db, { coord: units[n]!.coord, vec, qvec, baseline, dim, srcHash: srcHash(units[n]!.sum) });
    opts.onProgress?.(n + 1, N);
  }
  return { count: N, dim };
}
