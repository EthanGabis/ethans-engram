// DP-based recursive tree clustering for the atom → day pipeline.
//
// v9 SUBSET-DP (2026-06-10), evolved from the v8 prototype port (locked
// 2026-05-27). The algorithm here is pure: no DB access, no LLM, no logging.
//
// v8 → v9: v8 placed split boundaries at EXACTLY the top K-1 gaps, which made
// small clusters STRUCTURALLY FORCED (an isolated 2-4-atom burst flanked by
// the day's biggest gaps could only become a sub-5 cluster — no cost value
// could steer around it because every alternative K paid the same penalty;
// measured: 38% of prod clusters were sub-5, with a 94-100%-verbatim-copy
// collapse class concentrated in them). v9 widens the SEARCH instead:
// boundaries come from a top-M candidate set and the DP chooses any subset of
// ≤ MAX_CLUSTER_SIZE-1 of them — skipping a large gap (merging across it) and
// splitting at a small intra-burst gap (inlining its atoms as singletons) are
// both now inside the cost function's reach. Measured on all 51 prod days:
// sub-5 clusters 38% → 0, total clusters 879 → 527 (−40%), max depth 5 → 4, identical
// leaf coverage, time-incoherence (internal gap >1h) 0.2% → 2%.
//
// KNOWN COST (measured, accepted 2026-06-10): LIVE-mode churn. The global
// optimizer re-packs the day as atoms stream in (root slot competition), so
// step-to-step cluster-fingerprint reuse drops (~75-92% → ~37-75%) ≈ 1.5-2×
// more live cluster re-narrations on heavy dev days, until crystallization
// (freeze quiet clusters mid-day, repack at day close) lands. Batch/--full
// runs are unaffected. An ε-stability tilt was tested and falsified — the
// churn is inherent to size-targeting + full recompute, not tie-flipping.
//
// Tree-shape rules:
//   1. ≤11 children per cluster (HARD CAP — infeasible above).
//   2. Each cluster is EXPENSIVE — minimize total cluster count.
//   3. Splits prefer the largest activity gaps in the range (candidate set).
//   4. Clusters with <10 children pay a gentle undersize penalty; clusters
//      with <MIN_CLUSTER_SIZE children pay a HUGE (finite) penalty — chosen
//      only when no alternative exists, so a tree always exists (a hard
//      Infinity below MIN cascades to whole-day infeasibility via the
//      candidate structure; proven 2026-06-10).
//
// The day root (depth 0) is EXEMPT from cluster cost + cohesion penalty,
// because the calendar day always exists — it is not a "chosen" wrapper.
// The hard cap (≤11) still applies via `clusterCost` returning Infinity.

// ─── LOCKED CONSTANTS (v9, 2026-06-10; v8 base 2026-05-27) ──────────────
// Do not tune these without rerunning the measurement harness — v8 values
// were chosen against the May 13–24 archive; v9 additions were validated
// against all 51 prod days (see the v9 note above for the numbers).

export const LAYER_COST = 100;
export const UNDERSIZE_FACTOR = 5;
export const MAX_CLUSTER_SIZE = 11;
export const BOUNDARY_REWARD_CAP_SEC = 3600;
export const COHESION_THRESHOLD_SEC = 600;
export const COHESION_PENALTY_SCALE = 30;
/** v9: clusters below this child-count pay UNDERSIZE_HUGE per missing child. */
export const MIN_CLUSTER_SIZE = 5;
/** v9: finite-but-dominant penalty per child below MIN_CLUSTER_SIZE (depth ≥ 1).
 *  Must dwarf every legitimate cost signal (cohesion maxes ~150) but stay
 *  finite — Infinity below MIN makes ordinary days entirely infeasible. */
export const UNDERSIZE_HUGE = 10_000;
/** v9: number of candidate gap positions per range the subset-DP chooses from. */
export const CANDIDATE_GAPS = 16;
/** v9: exploration depth cap. Cost-optimal trees are depth ≤ ~6; the wider
 *  search would otherwise explore degenerate strip-one-atom chains hundreds
 *  of frames deep (stack overflow). Pruned branches return Infinity. (Since
 *  the f[0][1] fix every recursion is on a STRICT subrange, so termination is
 *  structural — the cap is belt-and-suspenders.) */
export const MAX_TREE_DEPTH = 12;
/** v9: memo/decay depth clamp. Cost depends on depth ONLY through (a) the
 *  0-vs-≥1 root exemption and (b) depthDecay's 1/(d+1)² reward scaling, which
 *  is < 0.05 of a gap reward by depth 4 — cost-irrelevant against LAYER_COST.
 *  Clamping lets the memo SHARE a range's solution across depths instead of
 *  re-solving it per depth (tie-degenerate inputs — zero-gap agent bursts —
 *  re-reached ranges at many depths and went quadratic; review 2026-06-10). */
export const DEPTH_CLAMP = 4;

// ─── PUBLIC TYPES ───────────────────────────────────────────────────────

export interface AtomInput {
  coord: string;
  startTs: number;
  endTs: number;
}

export interface DPTree {
  kind: "leaf" | "internal";
  startTs: number;
  endTs: number;
  /** Number of leaf atoms covered by this subtree. */
  size: number;
  /** Present on internal nodes; undefined/absent on leaves. */
  children?: DPTree[];
  /** Present on leaves; carries the originating atom's coord for downstream
   *  reconciliation (Phase 2). Absent on internal nodes. */
  atomCoord?: string;
}

export interface OptResult {
  cost: number;
  tree: DPTree;
  /** Number of interior + root clusters chosen (day root NOT counted). */
  clusterCount: number;
  /** Sum of (decayed) boundary rewards at every split chosen. */
  boundaryRewardSum: number;
  /** Sum of `clusterCost(K_i)` across every chosen cluster (incl. depth-0
   *  rawCC pre-exemption is NOT added — only what was actually paid). */
  clusterCostSum: number;
}

export interface DPMemo {
  best: Map<string, OptResult>;
  /** Candidate mode: false = top-gaps only (fast path, fits real days);
   *  true = top-gaps ∪ evenly-spaced (feasibility floor for tie-degenerate
   *  days — explodes the search ~2.5×, so it's the FALLBACK pass only). */
  evenCandidates?: boolean;
}

// ─── COST FUNCTIONS ─────────────────────────────────────────────────────

export function clusterCost(numChildren: number, depth: number = 1): number {
  if (numChildren > MAX_CLUSTER_SIZE) return Infinity;
  const base = LAYER_COST;
  const undersize = Math.max(0, 10 - numChildren) * UNDERSIZE_FACTOR;
  // v9: dominant-but-finite penalty for sub-MIN clusters. Per missing child,
  // so a forced small cluster still prefers 4 children over 2. The day root
  // (depth 0) is exempt — a 3-atom day legitimately sits flat under its root.
  const huge =
    depth >= 1 && numChildren < MIN_CLUSTER_SIZE
      ? (MIN_CLUSTER_SIZE - numChildren) * UNDERSIZE_HUGE
      : 0;
  return base + undersize + huge;
}

export function boundaryReward(gapSec: number): number {
  // Fix #1: capped at log(BOUNDARY_REWARD_CAP_SEC). Gaps over the cap (1h
  // by default) earn no more reward — splitting on a 6h gap is no better
  // than splitting on a 1h gap.
  return Math.log(Math.min(Math.max(gapSec, 1), BOUNDARY_REWARD_CAP_SEC));
}

export function depthDecay(depth: number): number {
  // Fix #2: deeper splits earn less reward. Keeps the algorithm from
  // happily nesting sessions inside sessions to harvest reward.
  return 1 / Math.pow(depth + 1, 2);
}

export function cohesionPenalty(atoms: AtomInput[], i: number, j: number): number {
  // Fix #3+#4: penalize clusters with a large MAX-internal-gap.
  // Cluster with max-internal-gap < COHESION_THRESHOLD_SEC pays 0.
  // Above that, penalty grows logarithmically, scaled by COHESION_PENALTY_SCALE.
  // This also subsumes "max time span" — a cluster spanning hours almost
  // always has at least one big internal gap.
  if (j <= i) return 0;
  let maxGap = 0;
  for (let k = i + 1; k <= j; k++) {
    const g = atoms[k]!.startTs - atoms[k - 1]!.endTs;
    if (g > maxGap) maxGap = g;
  }
  if (maxGap <= COHESION_THRESHOLD_SEC) return 0;
  return (Math.log(maxGap) - Math.log(COHESION_THRESHOLD_SEC)) * COHESION_PENALTY_SCALE;
}

// ─── GAP HELPERS ────────────────────────────────────────────────────────

export function gapSec(atoms: AtomInput[], rightIdx: number): number {
  // Gap BEFORE atoms[rightIdx]: startTs[rightIdx] − endTs[rightIdx-1].
  if (rightIdx <= 0 || rightIdx >= atoms.length) return 0;
  return Math.max(0, atoms[rightIdx]!.startTs - atoms[rightIdx - 1]!.endTs);
}

export function pickTopGaps(
  atoms: AtomInput[],
  i: number,
  j: number,
  k: number,
): number[] {
  // Return the indices (within [i+1..j]) of the top-k largest internal gaps,
  // sorted ascending by index so they form valid split points.
  const candidates: Array<{ idx: number; gap: number }> = [];
  for (let r = i + 1; r <= j; r++) {
    candidates.push({ idx: r, gap: gapSec(atoms, r) });
  }
  candidates.sort((a, b) => b.gap - a.gap);
  return candidates.slice(0, k).map((c) => c.idx).sort((a, b) => a - b);
}

// ─── LEAF / INTERNAL BUILDERS ───────────────────────────────────────────

function buildLeaf(atoms: AtomInput[], i: number, j: number): DPTree {
  // Leaves in this algorithm are produced only for size-1 segments (see the
  // K-loop in `bestParent`). The exported DPTree carries `atomCoord` for
  // single-atom leaves so downstream reconciliation can identify which atom
  // a leaf represents. For the degenerate fallback case (multi-atom leaf
  // with infinite cost), `atomCoord` is left undefined.
  const size = j - i + 1;
  const leaf: DPTree = {
    kind: "leaf",
    startTs: atoms[i]!.startTs,
    endTs: atoms[j]!.endTs,
    size,
  };
  if (size === 1) leaf.atomCoord = atoms[i]!.coord;
  return leaf;
}

// ─── DP TREE SEARCH ─────────────────────────────────────────────────────
//
// `bestParent(i, j, depth, memo)`: cheapest organization of atoms[i..j] under
// a SINGLE parent cluster. The parent's own cost IS included in the result.
//
// Search: try every K ∈ [2 .. min(N, MAX_CLUSTER_SIZE)] as the number of
// direct children. v9 SUBSET-DP: boundary CANDIDATES per range = the top
// CANDIDATE_GAPS gaps UNION ~MAX_CLUSTER_SIZE evenly-spaced positions (the
// even positions guarantee a balanced K-way split is always reachable, so a
// tie-heavy uniform-gap range can never cascade to infeasibility — the
// "cliff" found in review 2026-06-10). The DP (f/choice tables) chooses any
// subset of ≤ MAX_CLUSTER_SIZE-1 boundaries: skipping a gap = merging across
// it; choosing a micro-gap = inlining atoms as singletons. Each segment with
// size 1 becomes a singleton leaf child (no wrapping cost); each segment with
// size ≥ 2 recurses into `bestParent` at depth+1 (the cap applies at every
// level).
//
// K=1 for n≥2 is never materialized: the k=1 DP row is only filled for
// t ≥ 1 (a strict sub-range) — the t=0,k=1 cell would be `bestParent(i,j)`
// on the SAME range one depth deeper (infinite descent; also pure waste,
// since no transition ever reads f[0][1]).
//
// Day root (depth=0) is EXEMPT from cluster cost + cohesion (parentCC=0,
// cohesion=0, selfClusterCount=0). The MAX_CLUSTER_SIZE cap still applies
// because `clusterCost` returns Infinity above it — the day root just isn't
// charged for the cluster it does pick.

export function bestParent(
  atoms: AtomInput[],
  i: number,
  j: number,
  depth: number,
  memo: DPMemo,
): OptResult {
  // v9 exploration cap — see MAX_TREE_DEPTH. Pruned, not a quality bound:
  // cost-optimal trees sit at depth ≤ ~6.
  if (depth > MAX_TREE_DEPTH) {
    return { cost: Infinity, tree: buildLeaf(atoms, i, j), clusterCount: Infinity, boundaryRewardSum: 0, clusterCostSum: 0 };
  }
  // Clamp the memo key + decay depth (see DEPTH_CLAMP): identical costs ⇒
  // identical solutions, so depths ≥ DEPTH_CLAMP share one memo entry.
  const effDepth = Math.min(depth, DEPTH_CLAMP);
  const key = `${i}-${j}-${effDepth}`;
  const cached = memo.best.get(key);
  if (cached) return cached;

  const n = j - i + 1;

  // n=1: parent has 1 child (the single atom leaf). Only reachable at the
  // day root (a 1-atom day) — depth ≥ 1 single-atom segments become leaves,
  // never wrapped. Cost is whatever clusterCost(1, depth) says (at depth 0
  // the undersize-huge gate is off and the caller zeroes parentCC anyway);
  // it's the only option, so the absolute value is irrelevant.
  if (n === 1) {
    const tree: DPTree = {
      kind: "internal",
      startTs: atoms[i]!.startTs,
      endTs: atoms[j]!.endTs,
      size: 1,
      children: [buildLeaf(atoms, i, j)],
    };
    const cc = clusterCost(1, depth);
    const res: OptResult = {
      cost: cc,
      tree,
      clusterCount: 1,
      boundaryRewardSum: 0,
      clusterCostSum: cc,
    };
    memo.best.set(key, res);
    return res;
  }

  // n ≥ 2 — v9 SUBSET-DP: boundaries are CHOSEN from a candidate set (not
  // forced to be exactly the top K-1). Candidates = the top-CANDIDATE_GAPS
  // gaps UNION evenly-spaced positions. The even positions are the
  // feasibility floor: on tie-heavy ranges (uniform/zero gaps) the top-gap
  // list degenerates to the first CANDIDATE_GAPS indices, each level could
  // peel only ~CANDIDATE_GAPS atoms, and the depth cap made whole days
  // infeasible (the ≥~204-atom cliff, review 2026-06-10). With even
  // positions a balanced ≤MAX_CLUSTER_SIZE-way split always exists, bounding
  // depth at ~log_11(n) — no cliff.
  let best: OptResult | null = null;
  const candSet = new Set<number>(pickTopGaps(atoms, i, j, Math.min(CANDIDATE_GAPS, n - 1)));
  if (memo.evenCandidates) {
    for (let k = 1; k < MAX_CLUSTER_SIZE; k++) {
      const pos = i + Math.round((k * n) / MAX_CLUSTER_SIZE);
      if (pos > i && pos <= j) candSet.add(pos);
    }
  }
  const cands = [...candSet].sort((a, b) => a - b); // ascending indices
  const decay = depthDecay(effDepth);
  // K-independent terms, hoisted out of the loops (review 2026-06-10).
  const cohesionHere = depth === 0 ? 0 : cohesionPenalty(atoms, i, j);

  // Segment cost for [a..b]: singleton → free leaf; multi-atom → must recurse
  // (wrapped as a sub-cluster at depth+1). Cached per (a,b) within this call.
  const segCache = new Map<string, { cost: number; res: OptResult | null }>();
  const segCost = (a: number, b: number): { cost: number; res: OptResult | null } => {
    const k = `${a}-${b}`;
    const hit = segCache.get(k);
    if (hit) return hit;
    let out: { cost: number; res: OptResult | null };
    if (a === b) out = { cost: 0, res: null };
    else {
      const sub = bestParent(atoms, a, b, depth + 1, memo);
      out = { cost: sub.cost, res: sub };
    }
    segCache.set(k, out);
    return out;
  };

  // f[t][k] = min cost to cover [positions[t] .. j] with exactly k segments,
  // boundaries drawn from the candidate positions after t. choice[t][k] is
  // the next position index for reconstruction.
  const positions = [i, ...cands];
  const T = positions.length;
  // Per-position decayed boundary reward, computed once (was per (t,k) pair).
  const rewardAt: number[] = positions.map((p) => boundaryReward(gapSec(atoms, p)) * decay);
  const f: number[][] = Array.from({ length: T }, () => new Array(MAX_CLUSTER_SIZE + 1).fill(Infinity));
  const choice: number[][] = Array.from({ length: T }, () => new Array(MAX_CLUSTER_SIZE + 1).fill(-1));
  for (let t = T - 1; t >= 0; t--) {
    const p = positions[t]!;
    // k=1 (one segment [p..j]) only for t ≥ 1: the t=0 cell is bestParent on
    // the SAME range at depth+1 — an unread cell whose computation chained
    // full same-range DP solves down to the depth cap (review 2026-06-10).
    if (t >= 1) f[t]![1] = segCost(p, j).cost;
    for (let k = 2; k <= MAX_CLUSTER_SIZE; k++) {
      for (let u = t + 1; u < T; u++) {
        const sc = segCost(p, positions[u]! - 1);
        if (!isFinite(sc.cost)) continue;
        const rest = f[u]![k - 1]!;
        if (!isFinite(rest)) continue;
        const tot = sc.cost + rest - rewardAt[u]!;
        if (tot < f[t]![k]!) {
          f[t]![k] = tot;
          choice[t]![k] = u;
        }
      }
    }
  }

  // Pick the cheapest K from costs alone, then reconstruct exactly ONCE
  // (was: full reconstruction per improving K, all but the last discarded).
  let bestK = -1;
  let bestTotal = Infinity;
  let bestParentCC = 0;
  for (let K = 2; K <= Math.min(n, MAX_CLUSTER_SIZE); K++) {
    if (!isFinite(f[0]![K]!)) continue;
    // Parent pays clusterCost(K) + cohesionPenalty, EXCEPT the day root
    // (depth=0) is fully exempt — it's a calendar unit that always exists.
    // The hard cap still applies via `clusterCost` returning Infinity.
    const rawCC = clusterCost(K, depth);
    if (!isFinite(rawCC)) continue;
    const parentCC = depth === 0 ? 0 : rawCC;
    const total = parentCC + cohesionHere + f[0]![K]!;
    if (total < bestTotal) {
      bestTotal = total;
      bestK = K;
      bestParentCC = parentCC;
    }
  }

  if (bestK !== -1) {
    const childTrees: DPTree[] = [];
    let subClusters = 0;
    let subBoundary = 0;
    let subCCSum = 0;
    let t = 0;
    let k = bestK;
    while (k >= 1) {
      const p = positions[t]!;
      const u = k === 1 ? -1 : choice[t]![k]!;
      const segEnd = u === -1 ? j : positions[u]! - 1;
      if (p === segEnd) {
        childTrees.push(buildLeaf(atoms, p, segEnd));
      } else {
        const sub = segCost(p, segEnd).res;
        if (!sub || !isFinite(sub.cost)) {
          // Forward DP and reconstruction can only desync via a bug — make it
          // LOUD, not a silently suboptimal tree.
          throw new Error(
            `tree-clustering: reconstruction desync at [${p}..${segEnd}] depth=${depth} K=${bestK}`,
          );
        }
        childTrees.push(sub.tree);
        subClusters += sub.clusterCount;
        subBoundary += sub.boundaryRewardSum;
        subCCSum += sub.clusterCostSum;
      }
      if (u === -1) break;
      subBoundary += rewardAt[u]!;
      t = u;
      k--;
    }

    best = {
      cost: bestTotal,
      tree: {
        kind: "internal",
        startTs: atoms[i]!.startTs,
        endTs: atoms[j]!.endTs,
        size: n,
        children: childTrees,
      },
      clusterCount: (depth === 0 ? 0 : 1) + subClusters,
      boundaryRewardSum: subBoundary,
      clusterCostSum: bestParentCC + subCCSum,
    };
  }

  if (!best) {
    // Infeasible fallback. The cost is Infinity so callers will discard it.
    best = {
      cost: Infinity,
      tree: buildLeaf(atoms, i, j),
      clusterCount: Infinity,
      boundaryRewardSum: 0,
      clusterCostSum: 0,
    };
  }
  memo.best.set(key, best);
  return best;
}

// `optDayRoot`: the day root is `bestParent` on the whole day with depth=0
// (which triggers the cluster-cost + cohesion exemption above).
export function optDayRoot(atoms: AtomInput[], memo: DPMemo): OptResult {
  const N = atoms.length;
  if (N === 0) {
    return {
      cost: 0,
      tree: { kind: "leaf", startTs: 0, endTs: 0, size: 0 },
      clusterCount: 0,
      boundaryRewardSum: 0,
      clusterCostSum: 0,
    };
  }
  return bestParent(atoms, 0, N - 1, 0, memo);
}

// ─── DEPTH HELPER (for downstream labeling) ─────────────────────────────
//
// `depthFromLeaves` — leaf-centric depth used by Phase 2 to choose grain
// labels (session / super-session / super-super-session / …).
//   - leaf of size 1 → 0
//   - leaf of size ≥ 2 → 1 (degenerate; shouldn't appear from `optDayRoot`)
//   - internal with no children → 1
//   - internal → 1 + max(depthFromLeaves(child))

export function depthFromLeaves(tree: DPTree): number {
  if (tree.kind === "leaf") {
    if (tree.size === 1) return 0;
    return 1;
  }
  if (!tree.children || tree.children.length === 0) return 1;
  return 1 + Math.max(...tree.children.map(depthFromLeaves));
}

// ─── PUBLIC ENTRY ───────────────────────────────────────────────────────
//
// `computeDayTree` — the orchestrator-facing wrapper. Returns null when the
// day has no atoms (caller decides what to do; typically: skip the day).

export function computeDayTree(atoms: AtomInput[]): DPTree | null {
  if (atoms.length === 0) return null;
  // PASS 1: top-gap candidates only — fast, and sufficient for every real
  // day measured. PASS 2 (rare): tie-degenerate days (uniform/zero gaps —
  // back-to-back agent bursts) can make pass 1 infeasible (the ~204-atom
  // cliff, review 2026-06-10); retry with evenly-spaced candidate
  // augmentation, which guarantees a balanced split exists at every level.
  let memo: DPMemo = { best: new Map() };
  let result = optDayRoot(atoms, memo);
  if (!isFinite(result.cost)) {
    memo = { best: new Map(), evenCandidates: true };
    result = optDayRoot(atoms, memo);
  }
  // LOUD guard (review 2026-06-10): an infeasible root would return the
  // cost-Infinity fallback — a degenerate MULTI-ATOM LEAF with no children
  // and no atomCoord. The day walk silently matches neither of its branches
  // for that shape and then cleanupStaleClusters(visited=∅) would DELETE
  // every cluster in the day's window. With the evenly-spaced candidate
  // floor this should be unreachable; if it ever fires, fail the day's
  // narration visibly instead of corrupting data.
  if (!isFinite(result.cost) || (result.tree.kind === "leaf" && atoms.length > 1)) {
    throw new Error(
      `tree-clustering: no feasible day tree for ${atoms.length} atoms ` +
        `[${atoms[0]!.startTs}..${atoms[atoms.length - 1]!.endTs}] — ` +
        `degenerate fallback would corrupt the day; failing loudly instead`,
    );
  }
  return result.tree;
}
