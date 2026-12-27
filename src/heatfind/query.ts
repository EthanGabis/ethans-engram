// src/heatfind/query.ts — the heatfind query engine, the entry `find` routes to when the index is ready.
//
// Load vectors+baselines (vec+base only — NOT qvec; OS-cache-warm across calls), embed the query (query mode, FAST-fail so a down
// Ollama can't hang `find`), score cos(query, doc_n), p_n via the node's baseline, select (show-ranked + median/10 abstain), combine
// up the tree (min-p) + render with heat, append the substring literal-hits + the token-FTS floor, and pass everything through
// redact(). displayCoord / redact / embed are injectable so this unit-tests without a full prod DB.

import type { Database } from "bun:sqlite";
import { embed as realEmbed, ollamaReachable } from "./embed.ts";
import { p as scoreP } from "./baseline.ts";
import { select } from "./select.ts";
import { chunkText } from "./chunk.ts";
import { renderHeat, lexicalHits, type NodeRow, type AtomText } from "./tree.ts";
import { loadAllVectors, vectorCount, type LoadedVector } from "../db/lego-vectors.ts";
import { weekCoord } from "../grouper/week.ts";
import { legoToDateCoord } from "../render/tree-coord.ts";
import { redact } from "../render/redact.ts";
import { asofCutoff } from "../clock.ts";

export function heatfindIndexed(db: Database): boolean { return vectorCount(db) > 0; }
export async function heatfindAvailable(db: Database): Promise<boolean> { return heatfindIndexed(db) && (await ollamaReachable()); }

const cosTo = (q: Float32Array, qn: number, v: Float32Array): number => {
  let d = 0, vn = 0; for (let i = 0; i < v.length; i++) { d += q[i]! * v[i]!; vn += v[i]! ** 2; }
  return d / (qn * (Math.sqrt(vn) || 1e-9));
};

const RERANK_POOL = 30; // the cross-encoder reranks the top-N atoms by self-null heat
// Promote-only fusion: the warm reranker server (rerank.py) scores the top atoms; we lower each atom's p to the p at its
// reranker rank — i.e. fused rank = min(self-null rank, reranker rank). A buried-but-relevant atom surfaces; a well-ranked
// one is NEVER demoted (parameter-free, like min-p). Silent no-op when ENGRAM_RERANK_PORT is unset or the server is down.
async function rerankPromote(query: string, nodes: NodeRow[], pById: Map<string, number>, textByCoord: Map<string, string>): Promise<void> {
  const port = process.env.ENGRAM_RERANK_PORT;
  if (!port) return;
  const top = nodes.filter((n) => n.grain === "atom").map((n) => ({ coord: n.coord, p: pById.get(n.coord)! })).sort((a, b) => a.p - b.p).slice(0, RERANK_POOL);
  if (top.length < 2) return;
  let scores: number[];
  try {
    const r = await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: JSON.stringify({ query, docs: top.map((t) => (textByCoord.get(t.coord) ?? "").slice(0, 1200)) }), signal: AbortSignal.timeout(20000) });
    scores = ((await r.json()) as { scores?: number[] }).scores ?? [];
    if (!Array.isArray(scores) || scores.length !== top.length) return;
  } catch { return; }
  top.map((t, i) => ({ coord: t.coord, r: scores[i]! })).sort((a, b) => b.r - a.r)
    .forEach((x, rrIdx) => { const target = top[rrIdx]!.p; if (target < pById.get(x.coord)!) pById.set(x.coord, target); });
}

// ── keyword floor ──
// Embeddings can rank an atom low although its words match the query ("first meal" does not find
// "morning meal was leftover lentil soup"). The best K=5 bm25 matches are therefore always shown.
// They are added within the row limit and never replace a ranked row. An extra weak row costs the
// reader little; a missing one cannot be recovered.
const FTS_FLOOR_K = 5;     // probed: K=3→40%, K=5→51% conversion; bloat +0.9 rows — take the recall
const FLOOR_MIN_TOKEN = 4; // distinctive tokens only (mirrors the probed classifier); bm25 IDF does the rest
const FLOOR_STOP = new Set("the a an and or of to in on for with was were is are be been at by from that this you your yours i my me we our us he she it they them his her its their during which what when where who whom whose why how did do does had has have not no".split(" "));

const queryTokens = (query: string): string[] =>
  [...new Set(query.toLowerCase().match(/[a-z0-9']+/g) ?? [])].filter((t) => t.length >= FLOOR_MIN_TOKEN && !FLOOR_STOP.has(t));

function tokenFloor(db: Database, toks: string[], o: { cut?: number | null; win?: { start: number; end: number }; grain?: string; source?: string }): Set<string> {
  if (o.grain && o.grain !== "atom") return new Set(); // a non-atom view can't render atom floor rows (same rule as the lexical scan)
  if (toks.length === 0) return new Set();
  const match = toks.map((t) => `"${t.replaceAll('"', "")}"`).join(" OR ");
  let sql = `SELECT f.coord AS coord FROM legos_fts f JOIN legos l ON l.coord = f.coord WHERE legos_fts MATCH ? AND f.grain='atom' AND l.state='done'`;
  const args: (string | number)[] = [match];
  if (o.cut != null) { sql += " AND l.start_ts < ?"; args.push(o.cut); }
  if (o.win) { sql += " AND l.start_ts >= ? AND l.start_ts < ?"; args.push(o.win.start, o.win.end); }
  if (o.source) { sql += " AND json_extract(l.stats, '$.source') = ?"; args.push(o.source); }
  sql += ` ORDER BY bm25(legos_fts) LIMIT ${FTS_FLOOR_K}`;
  try { return new Set((db.query(sql).all(...args) as { coord: string }[]).map((r) => r.coord)); }
  catch { return new Set(); } // this DB has no legos_fts: no floor, the other two signals stand
}

// ── matching-passage snippet ──
// A one-line summary often leaves out the detail that the query asks for, and the start of the content
// rarely holds it. So the row shows the passage that matches, found in one of two ways:
//   1. By word: the first query token in the content.
//   2. By chunk: the chunk whose vector made the row hot. chunkText is deterministic, so splitting the
//      content again gives the same chunk. If the number of chunks differs from the number of vectors, the
//      index was built with another ENGRAM_CHUNK_MAX and this way is skipped.
// Otherwise the start of the content. A window has about SNIP_W characters, with an ellipsis where cut.
const SNIP_W = 800;      // total snippet window (matches the render-side ATOM_CONTENT_CAP)
const SNIP_BACK = 300;   // chars kept BEFORE the anchor (answers trail their match more than lead it)

function snippetFor(content: string, toks: string[], bestIdx: number | undefined, indexChunks: number): string {
  if (!content) return "";
  // read the env fresh per call (like defaultDbPath) so tests can build+query under one setting
  const RECHUNK_MAX = Number(process.env.ENGRAM_CHUNK_MAX) || 2000; // chunk2k indexes; count-validated below
  const flat = content.replace(/\s+/g, " ").trim(); // chunkText normalizes the same way — offsets align
  const cl = flat.toLowerCase();
  let at = -1;
  for (const t of toks) { const i = cl.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0 && bestIdx !== undefined && indexChunks > 1) {
    const chunks = chunkText(flat, RECHUNK_MAX);
    if (chunks.length === indexChunks && chunks[bestIdx]) {
      const c = chunks[bestIdx]!;
      return (bestIdx > 0 ? "…" : "") + c.slice(0, SNIP_W) + (c.length > SNIP_W || bestIdx < chunks.length - 1 ? "…" : "");
    }
  }
  if (at < 0) return flat.slice(0, SNIP_W); // no match → start of the content; render adds the trim flag
  const start = Math.max(0, at - SNIP_BACK);
  const end = Math.min(flat.length, start + SNIP_W);
  return (start > 0 ? "…" : "") + flat.slice(start, end).trim() + (end < flat.length ? "…" : "");
}

export type RenderOpts = {
  embed?: (texts: string[], kind: "query" | "doc", o?: any) => Promise<number[][]>;
  displayCoord?: (coord: string) => string;
  redactFn?: (text: string) => string;
  // Show matching passages under ★/☆ and the hottest atoms. ENGRAM_HEATFIND_ATOM_CONTENT=0 turns it off.
  atomContent?: boolean;
  // optional time window: restrict the candidate set (and the lexical scan) to [start, end). A pure
  // candidate-set filter — per-node baselines are full-corpus, so p-values + the abstain stay valid.
  window?: { start: number; end: number; label?: string };
  // `find "x" in <filter>` restrictions (same candidate-set-filter principle as window → abstain stays valid):
  // grain narrows to one grain (atoms/days); source narrows to one origin via legos.stats.$.source (mail/notes/chat).
  grain?: string;
  source?: string;
};

// ── computeHeat — the shared scoring ──
// Everything before selection and rendering: load the vectors, embed the query, score every node
// (min-p over chunks, optional rerank) and collect the word matches. `find` and `map` both use it, so
// they score the same way.
export type HeatComputation = {
  nodes: NodeRow[];
  pById: Map<string, number>;
  bestChunkIdx: Map<string, number>;
  chunksByBase: Map<string, { v: LoadedVector; idx: number }[]>;
  summaryByCoord: Map<string, string>;
  contentByCoord: Map<string, string>;
  atoms: (AtomText & { content: string; source?: string })[];
  exact: Set<string>;
  floor: Set<string>;
  qtoks: string[];
  cut: number | null;
};

export async function computeHeat(
  db: Database,
  query: string,
  opts: { embed?: RenderOpts["embed"]; window?: RenderOpts["window"]; grain?: string; source?: string } = {},
): Promise<HeatComputation> {
  const emb = opts.embed ?? realEmbed;
  const win = opts.window;
  const winSql = win ? " AND start_ts >= ? AND start_ts < ?" : "";
  const winParams: number[] = win ? [win.start, win.end] : [];
  // AS-OF cutoff — kept SEPARATE from the window so heat ORDER is preserved (a window forces
  // chrono order). When the clock is simulated, never score nodes dated on/after "now".
  const cut = asofCutoff();
  const cutSql = cut != null ? " AND start_ts < ?" : "";
  const cutP: number[] = cut != null ? [cut] : [];
  // `find "x" in <filter>` — grain narrows to one grain (atoms/days); source narrows via legos.stats.$.source
  // (mail/notes/chat). BOTH the heatmap nodes AND the lexical/atoms scan get the filter: source on both, and grain
  // on both too — so a non-atom grain (e.g. `in days`) makes the atom-grain lexical query empty (grain='atom' AND
  // grain='day'), which is correct: no phantom atom exact-hits counted into a view that can only render days.
  // Containers carry no single source → a source filter naturally yields a flat ranked ATOM list. Candidate-set
  // filters only — per-node baselines stay full-corpus, so p-values + the cold-abstain stay valid (like window).
  const grainSql = opts.grain ? " AND grain = ?" : "";
  const grainP: string[] = opts.grain ? [opts.grain] : [];
  const srcSql = opts.source ? " AND json_extract(stats, '$.source') = ?" : "";
  const srcP: string[] = opts.source ? [opts.source] : [];

  const vectors = loadAllVectors(db);
  if (vectors.size === 0) throw new Error("heatfind: index empty");
  // An atom can have several chunk vectors under coord#idx (build-index.ts). Group them under the atom's
  // coord and keep each chunk's index, so the snippet can name the best one. The atom's heat is the lowest p
  // of its chunks. A node without a '#' key has one vector.
  const chunksByBase = new Map<string, { v: LoadedVector; idx: number }[]>();
  for (const [key, v] of vectors) {
    const m = key.match(/#(\d+)$/);
    const base = m ? key.slice(0, -m[0].length) : key;
    const idx = m ? Number(m[1]) : 0;
    const a = chunksByBase.get(base); a ? a.push({ v, idx }) : chunksByBase.set(base, [{ v, idx }]);
  }
  const qv = Float32Array.from((await emb([query], "query", { retries: 1, timeoutMs: 8000 }))[0]!);
  let qn = 0; for (let i = 0; i < qv.length; i++) qn += qv[i]! ** 2; qn = Math.sqrt(qn) || 1e-9;

  const legos = db.query(`SELECT coord, parent_coord AS parent, grain, start_ts, COALESCE(summary,'') AS summary FROM legos WHERE state='done'${winSql}${cutSql}${grainSql}${srcSql}`).all(...winParams, ...cutP, ...grainP, ...srcP) as { coord: string; parent: string | null; grain: string; start_ts: number; summary: string }[];
  const summaryByCoord = new Map(legos.map((l) => [l.coord, l.summary.replace(/\s+/g, " ").trim()]));
  const nodes: NodeRow[] = legos.filter((l) => chunksByBase.has(l.coord)).map((l) => ({ coord: l.coord, parent: l.parent, grain: l.grain, start_ts: l.start_ts }));

  const atoms = db.query(`SELECT coord, start_ts, COALESCE(summary,'') || ' ' || COALESCE(content,'') AS text, COALESCE(content,'') AS content, json_extract(stats,'$.source') AS source FROM legos WHERE state='done' AND grain='atom'${winSql}${cutSql}${grainSql}${srcSql}`).all(...winParams, ...cutP, ...grainP, ...srcP) as (AtomText & { content: string; source?: string })[];
  const exact = lexicalHits(query, atoms);
  // Keyword floor, with the same filters. An exact match (★) wins over ☆.
  const qtoks = queryTokens(query);
  const floor = new Set([...tokenFloor(db, qtoks, { cut, win: win ? { start: win.start, end: win.end } : undefined, grain: opts.grain, source: opts.source })].filter((c) => !exact.has(c)));
  const contentByCoord = new Map(atoms.map((a) => [a.coord, a.content]));

  // An atom is as hot as its hottest chunk (min-p): it is wanted if any part of it answers the query. A long
  // document therefore has more chances to look hot. A correction for the number of chunks (Šidák) was
  // measured and hid long documents that did hold the answer. A weak row that is shown costs less than a
  // right one that is hidden. The index of the best chunk is kept for the snippet.
  const pById = new Map<string, number>();
  const bestChunkIdx = new Map<string, number>();
  for (const node of nodes) {
    const cs = chunksByBase.get(node.coord)!;
    let best = Infinity, bi = 0;
    for (const c of cs) { const p = scoreP(c.v.baseline, cosTo(qv, qn, c.v.vec)); if (p < best) { best = p; bi = c.idx; } }
    pById.set(node.coord, best); bestChunkIdx.set(node.coord, bi);
  }
  // PROMOTE-ONLY reranker fusion (env ENGRAM_RERANK_PORT): lifts a buried-but-relevant atom into view, never buries a good one.
  await rerankPromote(query, nodes, pById, new Map(atoms.map((a) => [a.coord, a.text])));
  return { nodes, pById, bestChunkIdx, chunksByBase, summaryByCoord, contentByCoord, atoms, exact, floor, qtoks, cut };
}

// ── the register line ──
// Lists every hot document on the topic (minutes, logs, reports; stored as source='note'). A period often
// has two or three of them, and a reader who finds one tends to stop there.
const REGISTER_CAP = 6;
export function registerLine(h: HeatComputation, disp: (c: string) => string): string | null {
  const strong = new Set<string>([...h.exact, ...h.floor]);
  for (const n of h.nodes) if (n.grain === "atom" && (h.pById.get(n.coord) ?? 1) < 0.1) strong.add(n.coord);
  const regs = h.atoms
    .filter((a) => a.source === "note" && strong.has(a.coord))
    .sort((a, b) => (h.pById.get(a.coord) ?? 1) - (h.pById.get(b.coord) ?? 1))
    .slice(0, REGISTER_CAP)
    .sort((a, b) => a.start_ts - b.start_ts);
  if (!regs.length) return null;
  const items = regs.map((a) => {
    const head = (h.summaryByCoord.get(a.coord) ?? a.text).replace(/\s+/g, " ").trim().slice(0, 60);
    return `${disp(a.coord)} ("${head}…")`;
  });
  return `📋 registers on this topic — the list-documents (minutes, logs, reports); read EVERY one before any count or status ships: ${items.join(" · ")}`;
}

/** Query-anchored verbatim snippet for an atom, from a finished computation. Shared by find + map. */
export function heatSnippet(h: HeatComputation, coord: string): string {
  return snippetFor(h.contentByCoord.get(coord) ?? "", h.qtoks, h.bestChunkIdx.get(coord), h.chunksByBase.get(coord)?.length ?? 1);
}

// ── the count line ──
// A count of matching records. Without it a reader counts the rows it happened to read and reports that
// number as a fact. Only atoms count, not summaries: exact text ∪ keyword floor ∪ strong heat. The number
// is a lower bound that depends on the query, so the count of exact matches is shown next to it.
const COUNT_HOT_P = 0.1;
export function countLine(h: HeatComputation): string | null {
  const strong = new Set<string>([...h.exact, ...h.floor]);
  for (const n of h.nodes) if (n.grain === "atom" && (h.pById.get(n.coord) ?? 1) < COUNT_HOT_P) strong.add(n.coord);
  if (!strong.size) return null;
  const byCoord = new Map(h.atoms.map((a) => [a.coord, a]));
  const days = new Set<string>();
  let count = 0;
  for (const c of strong) {
    const a = byCoord.get(c);
    if (!a) continue;
    count++;
    const d = new Date(a.start_ts * 1000);
    days.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`);
  }
  if (!count) return null;
  // Semantics carried IN the line (live probe: "board game night" = 115 records / 25 days
  // but ELEVEN actual game nights — a raw total copied as an event count would be a new
  // lie class). The line sizes the TOPIC and exposes under-digging; event counts come
  // from verified day rows.
  const main = `topic size: ≈${count} record${count > 1 ? "s" : ""} on ${days.size} distinct day${days.size > 1 ? "s" : ""} (${h.exact.size} exact) — if your notes cover fewer days than this, you under-dug; an EVENT count ("N nights", "N rides") is counted from day rows you verified, never from this total and never from your notes.`;
  return main + singleWordTail(h, days);
}

// ── the single-word line ──
// A query with several words matches only text that has the whole phrase: "Anna Weber" misses a message
// that says only "Anna". The match rule stays strict, because a common word would match everything.
// Instead this line reports the count for the single most useful word and suggests that search. qtoks has
// no stopwords and no short words. One line, one word, and only when it adds days that are not shown.
const SINGLE_WORD_MIN_EXTRA_DAYS = 5;
function singleWordTail(h: HeatComputation, viewDays: Set<string>): string {
  if (h.qtoks.length < 2) return "";
  const dk = (ts: number) => { const d = new Date(ts * 1000); return `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`; };
  let best: { tok: string; recs: number; days: number; extra: number } | null = null;
  for (const tok of h.qtoks.slice(0, 4)) {
    const hits = lexicalHits(tok, h.atoms);
    if (!hits.size) continue;
    const byCoord = new Map(h.atoms.map((a) => [a.coord, a]));
    const tokDays = new Set<string>();
    for (const c of hits) { const a = byCoord.get(c); if (a) tokDays.add(dk(a.start_ts)); }
    let extra = 0;
    for (const d of tokDays) if (!viewDays.has(d)) extra++;
    if (extra >= SINGLE_WORD_MIN_EXTRA_DAYS && (!best || extra > best.extra))
      best = { tok, recs: hits.size, days: tokDays.size, extra };
  }
  if (!best) return "";
  return `\n— single word "${best.tok}" alone: ≈${best.recs} records on ${best.days} days (${best.extra} days this view never lights) — map "${best.tok}" for the wider net.`;
}

// LATEST tail — the last words in memory on this topic. Heat orders by MATCH, which buries
// recency; every status/terminal question needs the thread's END. Newest few among the hot,
// exact, and floor atoms, date-descending, snippet inline. Skipped on windowed (chrono) finds —
// those already end at the newest hit.
const LATEST_K = 4;
export function latestBlock(h: HeatComputation, shownAtoms: Set<string>, disp: (c: string) => string, k: number = LATEST_K): string[] {
  const eligible = new Set<string>([...h.exact, ...h.floor, ...shownAtoms]);
  const byCoord = new Map(h.atoms.map((a) => [a.coord, a]));
  const rows = [...eligible]
    .map((c) => byCoord.get(c))
    .filter((a): a is AtomText & { content: string } => !!a)
    .sort((a, b) => b.start_ts - a.start_ts)
    .slice(0, k);
  if (rows.length === 0) return [];
  const out = ["", `LATEST on this — the memory's last words (statuses live here, not in old plans):`];
  rows.forEach((a, i) => {
    const snip = (heatSnippet(h, a.coord) || a.text).replace(/\s+/g, " ").trim();
    out.push(`  ${disp(a.coord).padEnd(18)} ${snip.length > 150 ? snip.slice(0, 150) + "…" : snip}${i === 0 ? "   ← the last word" : ""}`);
  });
  return out;
}

/** `engram last "<topic>"` — the thread's terminal state, cheap. The same scoring engine,
 *  serving ONLY the newest strong records, date-descending. One small command answers
 *  "what's the last word on this" — which is what every status must ship from. */
export async function renderLast(db: Database, query: string, opts: RenderOpts = {}): Promise<string> {
  const disp = opts.displayCoord ?? ((c: string) => legoToDateCoord(db, c) ?? c);
  const red = opts.redactFn ?? ((t: string) => redact(t));
  const h = await computeHeat(db, query, { embed: opts.embed });
  const hot = h.nodes
    .filter((n) => n.grain === "atom")
    .sort((a, b) => (h.pById.get(a.coord) ?? 1) - (h.pById.get(b.coord) ?? 1))
    .slice(0, 25)
    .map((n) => n.coord);
  const lines = latestBlock(h, new Set(hot), disp, 6);
  if (lines.length === 0)
    return red(`no trace of "${query}" — try find "${query}", or read the period the question names directly.`);
  const out = [`the last words on "${query}" — newest first (a thread's terminal state lives here, not in old plans):`, ...lines.slice(2)];
  const cl = countLine(h);
  if (cl) out.push("", cl);
  return red(out.join("\n"));
}

export async function renderHeatfind(db: Database, query: string, opts: RenderOpts = {}): Promise<string> {
  const disp = opts.displayCoord ?? ((c: string) => legoToDateCoord(db, c) ?? c);
  const red = opts.redactFn ?? ((t: string) => redact(t));
  const atomContent = opts.atomContent ?? process.env.ENGRAM_HEATFIND_ATOM_CONTENT !== "0";
  const win = opts.window;

  const h = await computeHeat(db, query, { embed: opts.embed, window: win, grain: opts.grain, source: opts.source });
  const scored = h.nodes.map((node) => ({ item: node, p: h.pById.get(node.coord)! }));
  const sel = select(scored);

  // concrete date for the cold-search banner — ONLY when the reader explicitly scoped a window
  // (that window IS the relevant period). Do NOT fall back to the asof/cutoff: that's the QUESTION
  // date ("today"), and for a "when did I first X" question the answer is BEFORE it, so suggesting it
  // sends the reader to the wrong end of the timeline.
  const coldRefTs = win?.start;
  const coldSuggestion = coldRefTs != null ? (() => { const d = new Date(coldRefTs * 1000); return `${d.getUTCDate()}.${d.getUTCMonth() + 1}.${d.getUTCFullYear()}`; })() : undefined;
  const snippetOf = (c: string) => heatSnippet(h, c);
  const out = renderHeat({ query, nodes: h.nodes, pById: h.pById, selection: sel, weekOf: weekCoord, displayCoord: disp, summaryOf: (c) => h.summaryByCoord.get(c) ?? "", contentOf: atomContent ? snippetOf : undefined, exact: h.exact, exactCount: h.exact.size, floor: h.floor, order: win ? "chrono" : "heat", windowLabel: win?.label, coldSuggestion });
  // LATEST rides every broad (heat-ordered) find that produced anything; windowed finds are chrono already.
  const parts = [out];
  const rl = registerLine(h, disp);
  if (rl) parts.unshift(rl);
  const cl = countLine(h);
  if (cl) parts.unshift(cl);
  if (!win && !(sel.abstain && h.exact.size === 0 && h.floor.size === 0)) {
    const shownAtoms = new Set(sel.abstain ? [] : sel.ranked.slice(0, 12).filter((s) => s.item.grain === "atom").map((s) => s.item.coord));
    parts.push(...latestBlock(h, shownAtoms, disp));
  }
  return red(parts.join("\n"));
}
