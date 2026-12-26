#!/usr/bin/env bun
// rhelm-rebuild-index.ts — rebuild a RHELM character's heatfind vector index WITH content-embedding.
// The daemon builds vectors via drain-vectors.ts (summary ONLY); build-index.ts embeds atom
// summary+content (the proven IE 18→55 lever). This copies the live DB (VACUUM INTO — a clean
// snapshot, never touches the original the baseline run is using) then rebuilds the copy's index.
//
//   RHELM_SRC=~/.engram-rag-pilot/rhelm-David_R._Ellis.db \
//   RHELM_DB=~/.engram-rag-pilot/rhelm-David_R._Ellis-ce.db \
//   ENGRAM_TZ=UTC bun benchmark/rhelm/rhelm-rebuild-index.ts
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { buildIndex } from "../../src/heatfind/build-index.ts";
import { chunkText } from "../../src/heatfind/chunk.ts";
import { embed as realEmbed } from "../../src/heatfind/embed.ts";

const SRC = process.env.RHELM_SRC!;        // original DB (the live baseline run reads this — read-only here)
const DST = process.env.RHELM_DB!;         // content-embed copy to build/rebuild
// Progress file for a second terminal; override per run.
const MIRROR = process.env.RHELM_MIRROR ?? "/tmp/rhelm-rebuild-progress.txt";

if (!SRC || !DST) { console.error("set RHELM_SRC and RHELM_DB"); process.exit(1); }
if (!existsSync(DST)) {
  console.log(`[rebuild] snapshot ${SRC} → ${DST} (VACUUM INTO, consistent, original untouched)`);
  const s = new Database(SRC, { readonly: true });
  s.exec(`VACUUM INTO '${DST}'`);
  s.close();
} else {
  console.log(`[rebuild] reusing existing copy ${DST}`);
}

const db = new Database(DST);
// total embeds = UNITS × 2 (doc + query modes). With section-grain (ENGRAM_CHUNK_MAX), a content-atom becomes one
// unit PER chunk, so counting legos under-states it (→ a >100% bar + negative ETA in the TUI). Count units the same
// way buildIndex does so the progress total is honest.
const CHUNK_MAX = Number(process.env.ENGRAM_CHUNK_MAX) || 0;
const units = CHUNK_MAX > 0
  ? (db.query("SELECT grain, COALESCE(content,'') AS content FROM legos WHERE state='done' AND length(COALESCE(summary,''))>0").all() as { grain: string; content: string }[])
      .reduce((n, r) => n + (r.grain === "atom" && r.content ? chunkText(r.content, CHUNK_MAX).length : 1), 0)
  : ((db.query("SELECT count(*) c FROM legos WHERE state='done' AND length(COALESCE(summary,''))>0").get() as any).c as number);
const total = units * 2;  // ×2: doc + query modes
console.log(`[rebuild] building content-embedded index on ${DST} (atoms = summary+content); ${total} embeds to do …`);
const t0 = Date.now();
let n = 0;
// PARALLEL embed: buildIndex hands us PAR*SUB texts per call; we split into PAR CONCURRENT
// sub-requests so Ollama keeps the GPU busy (it was half-idle serving one batch at a time).
const SUB = Number(process.env.REBUILD_SUB) || 64, PAR = Number(process.env.REBUILD_PAR ?? 6);
const EMB_TIMEOUT = Number(process.env.REBUILD_TIMEOUT_MS) || 120000;  // bigger full-content inputs need more than the 120s default
const logEmbed = async (texts: string[], kind: "query" | "doc") => {
  const chunks: string[][] = [];
  for (let i = 0; i < texts.length; i += SUB) chunks.push(texts.slice(i, i + SUB));
  const out = (await Promise.all(chunks.map((c) => realEmbed(c, kind, { timeoutMs: EMB_TIMEOUT })))).flat();
  n += texts.length;
  const el = (Date.now() - t0) / 1000;
  const line = `[rebuild] embedded ${n}/${total} (${((100 * n) / total).toFixed(0)}%) · ${kind} · ${(n / el).toFixed(1)} emb/s · ~${((el / n) * (total - n) / 60).toFixed(1)}m left`;
  console.log(line);
  try { writeFileSync(MIRROR, line); } catch { /* mirror is best-effort */ }
  return out;
};
const r = await buildIndex(db, { embed: logEmbed, batch: SUB * PAR });
console.log(`[rebuild] DONE: ${r.count} vectors, dim ${r.dim}, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
try { writeFileSync(MIRROR, ""); } catch { /* clear → TUI shows 'no run' until the eval starts */ }
db.close();
