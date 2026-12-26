// src/heatfind/select.ts — the LOCKED selection: NO significance cutoff. Show the warm region RANKED by heat; ABSTAIN only when
// it's all cold. "All cold" = the warmest p is NOT an order of magnitude below this query's OWN median (median ≈ 1.0 always —
// most nodes are unrelated to any one query, and the rank construction pins them at p≈1.0). So abstain iff min(p) ≥ median/10.
//
// Why this and not a threshold: it's self-relative, leans WARM (false-warm beats false-cold — the agent reads the heat and judges),
// and sits in a 10× empty gap (no query's warmest lands in [0.05, 0.5]). A zero-constant gap detector was tried head-to-head and
// broke on clean negatives — the bulk is universally pinned at p≈1.0, so the boundary is irreducible; we express it, not abolish it.
// The /10 is the ONLY tie to the embedder: re-verify it if the embedder is ever swapped to something much weaker (e.g. 0.6B).

export const COLD_FACTOR = 10; // warmest must be ≥ this-many× below the query's median to count as signal

export type Scored<T> = { item: T; p: number };
export type Selection<T> = { abstain: boolean; ranked: Scored<T>[]; warmest: number; median: number };

// p is a percentile in [0,1]; a degenerate/zero doc vector can make cos→NaN→p NaN. Treat any non-finite p as the
// COLDEST (1) so a garbage node can never sort to the front, become `warmest`, or flip abstain to false (NaN>=x is false).
const finite = (p: number): number => (Number.isFinite(p) ? p : 1);

export function select<T>(scored: Scored<T>[]): Selection<T> {
  if (scored.length === 0) return { abstain: true, ranked: [], warmest: 1, median: 1 };
  const ps = scored.map((s) => finite(s.p)).sort((a, b) => a - b);
  const warmest = ps[0]!;
  const median = ps[Math.floor(ps.length / 2)]!;
  const abstain = warmest >= median / COLD_FACTOR;
  // ranked is always provided (ascending by p); the caller renders it only when !abstain. No cutoff — the heat values do the work.
  const ranked = [...scored].sort((a, b) => finite(a.p) - finite(b.p));
  return { abstain, ranked, warmest, median };
}
