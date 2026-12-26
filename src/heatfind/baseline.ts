// src/heatfind/baseline.ts — per-node "baseline" fingerprint for self-null calibration.
//
// A node's baseline is the distribution of how the REST of memory aligns with it (cos of every other summary-as-query vs this
// node's doc vector, same-day excluded). To rank a query we ask where its score falls in this distribution: p = fraction of the
// baseline ≥ the query's score (LOW p = HOT).
//
// Storing the full distribution per node is quadratic (~160GB at a lifetime). The HYBRID keeps only what's needed, LOSSLESS for
// every lit decision (mass-compress-test: 1758 queries × 5275 nodes, 117,300 lit decisions, 0 divergence at M≥64):
//   - the EXACT top-M largest values  → the "hot tail" a real match must beat (a match is rank < ~52 ⊂ top-128)
//   - mean / std / count              → a monotone estimate for the cold "body" below the tail (never flips a lit decision)
// Storage is LINEAR (~M floats/node). insert() maintains it CONTINUOUSLY (streaming): a new value cracks the top-M (sorted array)
// or just updates Welford mean/var + count — so the index grows with engram, no batch rebuild.
//
// Body estimate uses a μ/σ normal tail (self-contained). The validated-precise alternative is the global standardized shape G
// (see prototype model-compare.ts); we use the simpler form because the body only ORDERS non-matches — it can't flip a hit.

export const DEFAULT_M = Number(process.env.HEAT_M ?? 128);

export type Baseline = {
  top: number[]; // the M largest values seen, kept sorted ASCENDING (top[0] = smallest of the kept M)
  m: number;     // capacity M
  mu: number;    // running mean of ALL values (Welford)
  s2: number;    // running Σ(x-mean)² (Welford) → variance = s2 / n
  n: number;     // total count of values seen
};

export function emptyBaseline(m: number = DEFAULT_M): Baseline {
  return { top: [], m, mu: 0, s2: 0, n: 0 };
}

// Streaming insert — O(M) worst case, the continuous-growth primitive. Welford for mean/variance + a fixed-size top-M.
export function insert(b: Baseline, x: number): void {
  b.n++;
  const d = x - b.mu; b.mu += d / b.n; b.s2 += d * (x - b.mu);
  if (b.top.length < b.m) {
    let i = b.top.length; b.top.push(x);
    while (i > 0 && b.top[i - 1]! > x) { b.top[i] = b.top[i - 1]!; i--; }
    b.top[i] = x;
  } else if (x > b.top[0]!) { // cracks the kept tail: drop the smallest (top[0]), slot x into ascending order
    let i = 0;
    while (i < b.m - 1 && b.top[i + 1]! < x) { b.top[i] = b.top[i + 1]!; i++; }
    b.top[i] = x;
  }
}

export function buildBaseline(values: ArrayLike<number>, m: number = DEFAULT_M): Baseline {
  const b = emptyBaseline(m);
  for (let i = 0; i < values.length; i++) insert(b, values[i]!);
  return b;
}

export function sigma(b: Baseline): number {
  return b.n > 1 ? Math.sqrt(b.s2 / b.n) || 1e-9 : 1e-9;
}

// p(score) = (1 + #{baseline ≥ score}) / (n+1).  EXACT when score is in the kept top-M tail (the lit region); a monotone μ/σ
// body estimate below it (always ≥ M/(n+1), since a sub-tail score is beaten by at least all M kept values).
//
// ACCEPTED RESIDUAL (tie-at-tailMin): if MORE than M values tie EXACTLY at tailMin (top[0]), the surplus copies spill to the
// un-counted body, so a query landing bit-exactly on that tied value reads warmer than truth. Reaching it needs >M (=128)
// byte-identical baseline cosines against one node — i.e. >128 byte-identical summaries cross-day — which real narration doesn't
// produce (distinct events embed distinctly; empty summaries are excluded upstream by staleOrMissing's length>0). A constant-free
// fix would need per-node tie multiplicity that defeats the compression, so we DOCUMENT rather than add a magic number; a full
// build-index is the clean reset. (Code-reviewed 2026-06-25.)
export function p(b: Baseline, score: number): number {
  const N = b.n;
  if (N === 0 || b.top.length === 0) return 1;
  const tailMin = b.top[0]!;
  if (score >= tailMin) {
    // EXACT: kept tail is sorted ascending → count values ≥ score via lower-bound
    let lo = 0, hi = b.top.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (b.top[mid]! < score) lo = mid + 1; else hi = mid; }
    const ge = b.top.length - lo;
    return (1 + ge) / (N + 1);
  }
  // BODY: score below the kept tail → all M kept values exceed it, plus the μ/σ-estimated body mass in (score, tailMin)
  const sd = sigma(b);
  const bodyFrac = Math.max(0, normalSurvival((score - b.mu) / sd) - normalSurvival((tailMin - b.mu) / sd));
  const ge = b.top.length + bodyFrac * N;
  return Math.min(1, (1 + ge) / (N + 1));
}

// ── serialization (for the lego_vectors BLOB). Float64 so Welford μ/s2 keep full precision. ──
export function serializeBaseline(b: Baseline): Buffer {
  const a = new Float64Array(5 + b.top.length);
  a[0] = b.m; a[1] = b.n; a[2] = b.mu; a[3] = b.s2; a[4] = b.top.length;
  for (let i = 0; i < b.top.length; i++) a[5 + i] = b.top[i]!;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength);
}
export function deserializeBaseline(buf: Uint8Array): Baseline {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); // copy → guarantees 8-byte alignment
  const a = new Float64Array(ab);
  const len = a[4]!; const top: number[] = new Array(len);
  for (let i = 0; i < len; i++) top[i] = a[5 + i]!;
  return { m: a[0]!, n: a[1]!, mu: a[2]!, s2: a[3]!, top };
}

// standard-normal survival Φ̄(z) = P(Z ≥ z), via erfc (Abramowitz–Stegun 7.1.26)
function normalSurvival(z: number): number { return 0.5 * erfc(z / Math.SQRT2); }
function erfc(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-x * x);
  return x >= 0 ? y : 2 - y;
}
