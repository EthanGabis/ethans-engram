// src/heatfind/select.ts — which rows to show. There is no significance cutoff: show the warm nodes ranked by
// heat, and report "nothing found" only when all are cold. All are cold when the lowest p is not at least ten times
// below the median of the same query. The median is always near 1.0, because most nodes have nothing to do with
// one query.
//
// A rule relative to the query needs no threshold that depends on the topic. It prefers a weak row over a missing
// one, because the agent can judge a row it sees. The factor 10 depends on the embedding model: check it again when
// that model changes.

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
