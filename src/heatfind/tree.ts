// src/heatfind/tree.ts — combine per-node significance UP the memory tree and render it.
//
// A node's heat is the lowest p in its subtree: a week is hot when one atom deep inside it is a strong match. A
// penalty for the size of the subtree (Simes) was tried and hid real matches in large weeks. A node "reads" when its
// own match is at least as good as anything below it; otherwise the reader should "drill" to the hotter descendant.
//
// Tree structure = parent_coord chain (atom→session*→day) + day→week by TIME CONTAINMENT (days have parent_coord=null; their week
// is weekOf(start_ts)). weekOf/dayOf are INJECTED so this module is pure + testable without timezone coupling — the verb passes
// engram's real weekCoord/dayCoord.
//
// Two kinds of rows are always shown: ★ an exact phrase in the atom's text, and ☆ the keyword floor, i.e. word
// matches that the embeddings rank low (computed in query.ts).

import type { Selection } from "./select.ts";

export type NodeRow = { coord: string; parent: string | null; grain: string; start_ts: number };

export function buildChildren(nodes: NodeRow[], weekOf: (ts: number) => string): Map<string, string[]> {
  const children = new Map<string, string[]>();
  const add = (par: string, c: string) => { (children.get(par) ?? children.set(par, []).get(par)!).push(c); };
  for (const r of nodes) if (r.parent) add(r.parent, r.coord);
  for (const r of nodes) if (r.grain === "day") add(weekOf(r.start_ts), r.coord); // week → its days (containment)
  return children;
}

// combined[coord] = min p over self + all descendants; descCombined[coord] = min p over descendants only (for read/drill).
export function combineMinP(nodes: NodeRow[], pById: Map<string, number>, weekOf: (ts: number) => string) {
  const children = buildChildren(nodes, weekOf);
  const combined = new Map<string, number>();
  const descCombined = new Map<string, number>();
  const visit = (coord: string): number => {
    const memo = combined.get(coord); if (memo !== undefined) return memo;
    combined.set(coord, pById.get(coord) ?? 1); // guard against cycles (shouldn't occur in the tree)
    let own = pById.get(coord) ?? 1, descBest = 1;
    for (const c of children.get(coord) ?? []) { const cc = visit(c); if (cc < descBest) descBest = cc; }
    const best = descBest < own ? descBest : own;
    combined.set(coord, best); descCombined.set(coord, descBest);
    return best;
  };
  for (const r of nodes) visit(r.coord);
  return { combined, descCombined, children };
}

export function modeOf(coord: string, pById: Map<string, number>, descCombined: Map<string, number>): "read" | "drill" {
  const own = pById.get(coord) ?? 1, desc = descCombined.get(coord) ?? 1;
  return own <= desc ? "read" : "drill";
}

// ── lexical channel ──
// Exact contiguous-substring match over atom text (names / verbatim phrases). Returns the SET of matching atom
// coords — NO dedup, NO snippet, NO cap. The render layer uses it to flag rows with ★ and to GUARANTEE exact
// matches show up; the agent READS the node for content (the map itself carries no prose).
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ");
export type AtomText = { coord: string; text: string; start_ts: number };

export function lexicalHits(query: string, atoms: AtomText[]): Set<string> {
  const nq = norm(query);
  const hits = new Set<string>();
  if (!nq) return hits;
  for (const a of atoms) if (norm(a.text).includes(nq)) hits.add(a.coord);
  return hits;
}

// ── render ──
const BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"];
export function bar(p: number, width = 6): string {
  const nlp = Math.max(0, -Math.log10(Math.max(p, 1e-12))); const f = Math.min(1, nlp / 4); const e = Math.round(f * width * 8);
  return ("█".repeat(Math.floor(e / 8)) + (e % 8 ? BLOCKS[e % 8] : "")).slice(0, width).padEnd(width);
}

// Text shown under atom rows: the detail that a summary leaves out (a dish, an address, a list). The caller passes
// the passage that matches the query, not the start of the document. ★ and ☆ rows always show it, because their
// summary alone often does not explain why they match.
const K_ATOM_CONTENT = 3;       // ranked (non-guaranteed) atom rows that carry content, hottest first
const MAX_CONTENT_ROWS = 8;     // hard bound on content-carrying rows per map (bounds map size)
const AMBIG_PASSAGES = 3;       // with this many passage rows, readers quote the wrong one; add a warning
const ATOM_CONTENT_CAP = 800;   // per-atom char cap (the caller's snippet is expected to fit)

// Render: dates + heat NUMBERS + grain + ★/☆. The map says WHERE to look; ★/☆ + the hottest atoms additionally
// carry the matching verbatim passage inline so the answer-bearing specific is on the map. One unified list —
// guaranteed rows sit at their heat position and never EVICT a ranked row (append-within-MAX).
export function renderHeat(opts: {
  query: string;
  nodes: NodeRow[];
  pById: Map<string, number>;
  selection: Selection<NodeRow>;
  weekOf: (ts: number) => string;
  displayCoord: (coord: string) => string;
  summaryOf?: (coord: string) => string; // the node's narrated summary (one sentence for an atom) — the distilled memory, shown ON the map
  contentOf?: (coord: string) => string; // the atom's matching VERBATIM passage (query-anchored snippet) — shown inline under ★/☆ + hottest atom rows. ATOMS only.
  exact?: Set<string>;          // coords of exact text matches → flagged ★ + guaranteed visible
  exactCount?: number;          // total exact matches (for the "narrow" hint)
  floor?: Set<string>;          // keyword floor: word matches that the embeddings rank low → marked ☆ and always shown (caller excludes ★ coords)
  order?: "heat" | "chrono";    // broad = heat (hottest first); windowed = chrono (oldest first)
  show?: number;
  windowLabel?: string;
  coldSuggestion?: string;      // a concrete D.M.YYYY (from the query window / asof) → put a ready-to-read command in the cold banner
}): string {
  const { query, nodes, pById, selection, weekOf, displayCoord, summaryOf = () => "", contentOf, exact = new Set<string>(), exactCount = 0, floor = new Set<string>(), order = "heat", show = 12, windowLabel, coldSuggestion } = opts;
  // heat number: higher = hotter. p≈1 → ~0 (cold); p=1e-3 → 3.0; p=1e-4 → 4.0 (strong match).
  const heatNum = (p: number) => (-Math.log10(Math.max(p, 1e-12))).toFixed(1);
  const out: string[] = [`heatmap for "${query}"${windowLabel ? ` · ${windowLabel}` : ""}  (heat = match strength, higher is hotter · ↓N = something inside is hotter, drill in · ★ = exact text match · ☆ = strong word match · indented text under a row = the matching passage, verbatim · read the node for the full text):`];

  if (selection.abstain && exact.size === 0 && floor.size === 0) {
    // A cold search does not prove that the memory is empty: the agent's words may differ from the words in
    // the memory. The message must not say "not in memory", because an agent then gives up. It points to
    // the date tree instead.
    out.push(`  ⚠ no strong keyword match for "${query}"${windowLabel ? ` · ${windowLabel}` : ""} — but a cold search is NOT proof it's absent; the memory often phrases a fact differently than your query. If the question names a time, read that whole period directly — a month (\`<month>.YYYY\`, e.g. \`3.2024\`), a week (\`W.<date>\`, e.g. \`W.7.3.2024\`), or a day (\`<date> 30k\`, e.g. \`7.3.2024 30k\`) — and drill its atoms. Conclude it isn't in memory only after the relevant period reads silent too.${coldSuggestion ? ` — fastest move after a cold search is to READ THE DATE: ${coldSuggestion} 30k (that day), or W.${coldSuggestion} (the week), or ${coldSuggestion.split(".").slice(1).join(".")} (the month).` : ""}`);
    return out.join("\n");
  }

  const { descCombined } = combineMinP(nodes, pById, weekOf);
  const nodeByCoord = new Map(nodes.map((n) => [n.coord, n]));

  // Shown: the hottest `show` nodes (none on a full abstain), plus every exact match, plus the keyword floor.
  // The total is capped, so a name that appears all year cannot flood the list. The extra rows never replace a
  // ranked row.
  const MAX = Math.max(show, 16);
  const display: NodeRow[] = [];
  const seen = new Set<string>();
  if (!selection.abstain) {
    for (const s of selection.ranked) { if (display.length >= show) break; display.push(s.item); seen.add(s.item.coord); }
  }
  for (const coord of exact) {
    if (seen.has(coord) || display.length >= MAX) continue;
    const n = nodeByCoord.get(coord);
    if (n) { display.push(n); seen.add(coord); }
  }
  for (const coord of floor) {
    if (seen.has(coord) || display.length >= MAX) continue;
    const n = nodeByCoord.get(coord);
    if (n) { display.push(n); seen.add(coord); }
  }

  if (order === "chrono") display.sort((a, b) => a.start_ts - b.start_ts);
  else display.sort((a, b) => (pById.get(a.coord) ?? 1) - (pById.get(b.coord) ?? 1));

  let rankedShown = 0, contentShown = 0;
  for (const n of display) {
    const own = pById.get(n.coord) ?? 1;
    const desc = descCombined.get(n.coord) ?? 1;
    const drill = desc < own ? ` ↓${heatNum(desc)}` : "";
    out.push(`${exact.has(n.coord) ? "★ " : floor.has(n.coord) ? "☆ " : "  "}${displayCoord(n.coord).padEnd(18)} heat ${heatNum(own).padStart(4)}${drill.padEnd(6)} ${n.grain.padEnd(7)} ${summaryOf(n.coord)}`);
    // matching passage under: every guaranteed (★/☆) row + the hottest K ranked atom rows — bounded overall.
    if (n.grain === "atom" && contentOf && contentShown < MAX_CONTENT_ROWS) {
      const guaranteed = exact.has(n.coord) || floor.has(n.coord);
      if (guaranteed || rankedShown < K_ATOM_CONTENT) {
        const full = contentOf(n.coord).trim();
        if (full) {
          contentShown++;
          if (!guaranteed) rankedShown++;
          const truncated = full.length > ATOM_CONTENT_CAP;
          const body = truncated ? full.slice(0, ATOM_CONTENT_CAP).trimEnd() + "…" : full;
          for (const line of body.split("\n")) out.push(`       ${line}`);
          if (truncated) out.push(`       ↳ truncated — read ${displayCoord(n.coord)} for the full text`);
        }
      }
    }
  }

  // When several rows show similar passages, readers quote the first and do not open it. Say that
  // a passage is a candidate, but only on such maps.
  if (contentOf && contentShown >= AMBIG_PASSAGES) {
    out.push(`  ⚠ ${contentShown} rows above carry similar matching passages — passages are candidates, not answers. Before answering from any passage, read its node (the date-address on its row) to confirm it is the right one.`);
  }

  // Several hits on one day: the answer is often in another part of that day, so suggest reading the
  // whole day. A full-day read also includes the records.
  const dayOf = (c: string): string | null => (displayCoord(c).match(/^(?:W\.)?(\d{1,2}\.\d{1,2}\.\d{4})/) ?? [])[1] ?? null;
  const byDay = new Map<string, number>();
  for (const n of display) { const d = dayOf(n.coord); if (d) byDay.set(d, (byDay.get(d) ?? 0) + 1); }
  const clustered = [...byDay.entries()].filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3);
  for (const [d, k] of clustered) out.push(`  ⚑ ${k} hits on ${d} — read the whole day: ${d} 30k`);

  const shownExact = display.reduce((k, n) => k + (exact.has(n.coord) ? 1 : 0), 0);
  if (exactCount > shownExact) {
    out.push("", `${exactCount} exact "${query}" matches in all — narrow to a period to see the rest, e.g. find "${query}" 3.2025`);
  }
  return out.join("\n");
}
