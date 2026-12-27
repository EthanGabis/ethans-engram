// Clusters the atoms of a day into a tree with a dynamic program. Pure: no DB, no model, no log.
//
// The boundaries of a range come from its largest gaps, and the program may use any subset of them.
// Splitting exactly at the largest gaps would force small clusters: a burst of 2-4 atoms between the
// two biggest gaps of a day could only become a cluster of its own. Here it can be merged across a
// gap or left as single atoms.
//
// Known cost: in live use the whole day is optimized again when atoms arrive, so clusters change
// during the day and some are narrated more than once. A catchup sees the full day and is not affected.
//
// Rules:
//   1. At most 11 children per cluster.
//   2. Each cluster costs a model call, so use few.
//   3. Prefer to split at the largest gaps.
//   4. A cluster with fewer than 10 children pays a small penalty, and one with fewer than
//      MIN_CLUSTER_SIZE a very large but finite one. An infinite penalty would leave some days
//      without any valid tree.
//
// The day itself (depth 0) pays no cluster cost and no cohesion penalty, because it always exists. The
// limit of 11 children applies to it too.

// ─── constants ──────────────────────────────────────────────────────────
// Chosen by inspection of real days, not learned. A change alters the tree of every day.

export const LAYER_COST = 100;
export const UNDERSIZE_FACTOR = 5;
export const MAX_CLUSTER_SIZE = 11;
export const BOUNDARY_REWARD_CAP_SEC = 3600;
export const COHESION_THRESHOLD_SEC = 600;
export const COHESION_PENALTY_SCALE = 30;
/** Clusters below this child count pay UNDERSIZE_HUGE per missing child. */
export const MIN_CLUSTER_SIZE = 5;
/**
 * Penalty per child below MIN_CLUSTER_SIZE (depth ≥ 1). Larger than every other cost (cohesion
 * stays below about 150) but finite, so an ordinary day always has a valid tree.
 */
export const UNDERSIZE_HUGE = 10_000;
/** Number of candidate gaps per range. */
export const CANDIDATE_GAPS = 16;
/**
 * Depth limit of the search. The best trees have a depth of about 6 at most; without the limit the
 * search follows chains that remove one atom per level and overflows the stack. A branch that is
 * cut returns Infinity.
 */
export const MAX_TREE_DEPTH = 12;
/**
 * Depth is clamped to this value in the memo key. It affects the cost only through the exemption
 * of the root and the factor 1/(d+1)² on the split reward, which hardly matters from depth 4 on.
 * Clamping lets the depths share solutions; otherwise a range with many equal gaps is solved again
 * at every depth.
 */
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
  /** The atom's coord. Only on leaves. */
  atomCoord?: string;
}

export interface OptResult {
  cost: number;
  tree: DPTree;
  /** Number of interior + root clusters chosen (day root NOT counted). */
  clusterCount: number;
  /** Sum of (decayed) boundary rewards at every split chosen. */
  boundaryRewardSum: number;
  /** Sum of the cluster costs that were paid. The exempt root is not included. */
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
  // Per missing child, so a cluster that must be small still prefers 4 children over 2. The day
  // (depth 0) is exempt: a day with 3 atoms simply has 3 children.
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

// ─── search ─────────────────────────────────────────────────────────────
//
// `bestParent(i, j, depth, memo)`: the cheapest way to put atoms[i..j] under one parent cluster,
// including the parent's own cost.
//
// It tries every K ∈ [2 .. min(N, MAX_CLUSTER_SIZE)] as the number of children. The candidate
// boundaries are the top CANDIDATE_GAPS gaps; a second pass adds evenly spaced positions, so a range
// of equal gaps can always be split in a balanced way. The program (tables f and choice) picks at most
// MAX_CLUSTER_SIZE-1 of them. A segment of one atom becomes a leaf; a longer one recurses at depth+1.
//
// K=1 is never computed for a full range: it would be the same range one level deeper, without end.
//
// The root (depth 0) pays no cluster cost and no cohesion penalty.

export function bestParent(
  atoms: AtomInput[],
  i: number,
  j: number,
  depth: number,
  memo: DPMemo,
): OptResult {
  // Cut the search here, see MAX_TREE_DEPTH.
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

  // n ≥ 2: choose the boundaries from the candidate set. When all gaps are equal, the "largest"
  // ones are simply the first ones, and each level could split off only a few atoms. Evenly
  // spaced positions guarantee a balanced split, so the depth stays near log_11(n).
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
  // Terms that do not depend on K, computed once.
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
    // k=1 (one segment [p..j]) only for t ≥ 1. At t=0 it is the same range one level deeper, and
    // nothing reads that cell.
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
          // The two passes can disagree only through a bug. Throw, instead of returning a worse tree.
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

// ─── depth ──────────────────────────────────────────────────────────────
//
// `depthFromLeaves` — depth counted from the leaves:
//   - leaf of size 1 → 0
//   - leaf of size ≥ 2 → 1 (`optDayRoot` does not produce it)
//   - internal without children → 1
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
  // First try only the largest gaps, which is fast and enough for ordinary days. A day with many
  // equal gaps can have no valid tree that way; the second try adds evenly spaced positions.
  let memo: DPMemo = { best: new Map() };
  let result = optDayRoot(atoms, memo);
  if (!isFinite(result.cost)) {
    memo = { best: new Map(), evenCandidates: true };
    result = optDayRoot(atoms, memo);
  }
  // No valid tree: fail the day. The fallback would be a single leaf with many atoms, which the
  // day walk does not handle; it would then delete every cluster of the day. The evenly spaced
  // positions should make this unreachable.
  if (!isFinite(result.cost) || (result.tree.kind === "leaf" && atoms.length > 1)) {
    throw new Error(
      `tree-clustering: no feasible day tree for ${atoms.length} atoms ` +
        `[${atoms[0]!.startTs}..${atoms[atoms.length - 1]!.endTs}] — ` +
        `degenerate fallback would corrupt the day; failing loudly instead`,
    );
  }
  return result.tree;
}
