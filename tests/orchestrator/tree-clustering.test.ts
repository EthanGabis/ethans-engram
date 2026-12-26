// Phase 2.4 — DP tree-clustering algorithm tests.
//
// Locks v8 behavior of `src/orchestrator/tree-clustering.ts` (see header
// comment there for the rules). The algorithm is pure (no DB, no LLM), so
// every test is a synthetic AtomInput[] in, DPTree out.
//
// IMPORTANT — day-root exemption is load-bearing for these tests' shapes:
// at depth 0 the day root pays neither `clusterCost(K)` nor `cohesionPenalty`,
// only the `clusterCost` HARD CAP (≤11 children) applies. As a consequence,
// flat days collapse to "day root with N direct atom leaves" rather than
// growing intermediate session wrappers — wrappers cost money and the day
// root would rather inline.
//
// Sub-cluster wrappers therefore appear only when:
//   1. The day has > 11 atoms (hard cap forces splitting somewhere), OR
//   2. The boundary-reward + savings from grouping outweigh the
//      sub-cluster's `clusterCost` + cohesion penalty.
//
// All depth/structure expectations below were verified by running
// `computeDayTree` on each input during test authoring.

import { describe, it, expect } from "bun:test";
import {
  computeDayTree,
  optDayRoot,
  depthFromLeaves,
  cohesionPenalty,
  clusterCost,
  MAX_CLUSTER_SIZE,
  COHESION_THRESHOLD_SEC,
  type AtomInput,
  type DPTree,
  type DPMemo,
} from "../../src/orchestrator/tree-clustering";

// ─── helpers ────────────────────────────────────────────────────────────

/** Build AtomInput[] from a list of start timestamps. Each atom is a
 *  zero-duration point event (startTs === endTs) — that's the shape Phase 2
 *  reconciliation will feed in for atoms, since an atom's endTs is just
 *  the last event's ts. */
function makeAtoms(startTimes: number[]): AtomInput[] {
  return startTimes.map((s, i) => ({
    coord: `A-${String(i).padStart(3, "0")}`,
    startTs: s,
    endTs: s,
  }));
}

/** Count all leaf nodes anywhere in the tree. Used as a structural
 *  invariant — every input atom must be represented by exactly one leaf. */
function countLeaves(tree: DPTree): number {
  if (tree.kind === "leaf") return tree.size;
  return (tree.children ?? []).reduce((acc, c) => acc + countLeaves(c), 0);
}

/** Count internal nodes anywhere in the tree (day root included). */
function countInternal(tree: DPTree): number {
  if (tree.kind === "leaf") return 0;
  return 1 + (tree.children ?? []).reduce((acc, c) => acc + countInternal(c), 0);
}

/** Collect all atomCoord values across leaves, in tree order. */
function collectAtomCoords(tree: DPTree): string[] {
  if (tree.kind === "leaf") return tree.atomCoord ? [tree.atomCoord] : [];
  return (tree.children ?? []).flatMap(collectAtomCoords);
}

// ─── tests ──────────────────────────────────────────────────────────────

describe("computeDayTree — flat days", () => {
  it("dp-flat-day: 5 atoms 60s apart collapse to day-root with 5 direct leaves", () => {
    // 5 tight atoms, each 60s after the previous. With day-root exemption,
    // K=5 (all direct leaves) wins — no sub-cluster wrapping cost is paid,
    // and the 4 inter-atom gap rewards make the total cost slightly negative.
    const atoms = makeAtoms([0, 60, 120, 180, 240]);
    const tree = computeDayTree(atoms);
    expect(tree).not.toBeNull();
    expect(tree!.kind).toBe("internal");
    expect(tree!.children?.length).toBe(5);
    expect(tree!.children!.every((c) => c.kind === "leaf")).toBe(true);
    // depthFromLeaves = 1 means "leaves directly under day root, no nesting".
    expect(depthFromLeaves(tree!)).toBe(1);
    // Every input atom appears as a leaf exactly once.
    expect(countLeaves(tree!)).toBe(5);
    expect(collectAtomCoords(tree!)).toEqual(["A-000", "A-001", "A-002", "A-003", "A-004"]);
  });
});

describe("computeDayTree — single-cluster day at the hard cap", () => {
  it("dp-single-cluster: 11 tightly-clustered atoms collapse to day-root with 11 direct leaves", () => {
    // 11 atoms exactly at the MAX_CLUSTER_SIZE limit. Day root can still
    // host all of them as direct children (K=11 is feasible). No nested
    // sub-cluster is needed — the "single cluster wrapping all 11" IS the
    // day root itself.
    const atoms = makeAtoms(Array.from({ length: 11 }, (_, i) => i * 60));
    const tree = computeDayTree(atoms);
    expect(tree).not.toBeNull();
    expect(tree!.kind).toBe("internal");
    expect(tree!.children?.length).toBe(11);
    expect(tree!.children!.every((c) => c.kind === "leaf")).toBe(true);
    expect(depthFromLeaves(tree!)).toBe(1);
    expect(countLeaves(tree!)).toBe(11);
  });
});

describe("computeDayTree — multi-cluster shallow", () => {
  it("dp-multi-cluster-shallow: 18 atoms split by 3 large gaps produce sub-clusters at depth 1", () => {
    // 18 atoms in 4 sessions of 5/4/5/4 separated by 3-hour gaps. The hard
    // cap forces day root to wrap some atoms in sub-clusters (18 > 11).
    // The biggest gaps determine the splits, so sub-clusters align on
    // session boundaries. Every sub-cluster is a DIRECT child of the day
    // root (depth 1) — no nesting beyond that.
    const ts: number[] = [];
    let t = 0;
    const sessionSizes = [5, 4, 5, 4];
    for (let s = 0; s < sessionSizes.length; s++) {
      for (let i = 0; i < sessionSizes[s]!; i++) {
        ts.push(t);
        t += 60;
      }
      if (s < sessionSizes.length - 1) t += 3 * 3600;
    }
    const tree = computeDayTree(makeAtoms(ts));
    expect(tree).not.toBeNull();
    expect(tree!.kind).toBe("internal");
    // Root respects the hard cap.
    expect(tree!.children!.length).toBeLessThanOrEqual(MAX_CLUSTER_SIZE);
    // At least one direct child is an internal sub-cluster (>11 forced it).
    const internalChildren = tree!.children!.filter((c) => c.kind === "internal");
    expect(internalChildren.length).toBeGreaterThanOrEqual(1);
    // Sub-clusters live at depth 1 of the leaf tree (one wrap above leaves).
    for (const sub of internalChildren) {
      expect(depthFromLeaves(sub)).toBe(1);
      // No grandchildren are internal — shallow nesting only.
      expect(sub.children!.every((cc) => cc.kind === "leaf")).toBe(true);
    }
    // depthFromLeaves at root = 2 (day root → sub-cluster → leaf).
    expect(depthFromLeaves(tree!)).toBe(2);
    // All 18 atoms represented.
    expect(countLeaves(tree!)).toBe(18);
    expect(new Set(collectAtomCoords(tree!)).size).toBe(18);
  });
});

describe("computeDayTree — deep nesting", () => {
  it("dp-deep-nesting: 60 atoms with a dense 22-block force nested sub-clusters", () => {
    // Layout: 19 sparse (30-min spacing) → 2h gap → 22 dense (60s spacing)
    //         → 2h gap → 19 sparse. The dense block has 22 atoms, twice
    // the hard cap, so it MUST split into nested sub-clusters. depthFromLeaves
    // ≥ 3 confirms recursion deeper than one level.
    const ts: number[] = [];
    let t = 0;
    for (let i = 0; i < 19; i++) { ts.push(t); t += 30 * 60; }
    t += 2 * 3600;
    for (let i = 0; i < 22; i++) { ts.push(t); t += 60; }
    t += 2 * 3600;
    for (let i = 0; i < 19; i++) { ts.push(t); t += 30 * 60; }

    const tree = computeDayTree(makeAtoms(ts));
    expect(tree).not.toBeNull();
    // Day root respects hard cap.
    expect(tree!.children!.length).toBeLessThanOrEqual(MAX_CLUSTER_SIZE);
    // Multiple internal sub-clusters somewhere.
    expect(countInternal(tree!)).toBeGreaterThanOrEqual(3);
    // True nesting beyond depth 1.
    expect(depthFromLeaves(tree!)).toBeGreaterThanOrEqual(3);
    // All 60 atoms accounted for.
    expect(countLeaves(tree!)).toBe(60);
    expect(new Set(collectAtomCoords(tree!)).size).toBe(60);

    // Find at least one sub-cluster (anywhere in the tree) that itself
    // contains another internal child — i.e. a "super-session" wrapping
    // sub-clusters. This is the structural signature of forced deep nesting.
    function hasSuperSession(t: DPTree): boolean {
      if (t.kind === "leaf") return false;
      const kids = t.children ?? [];
      const hasInternalKid = kids.some((c) => c.kind === "internal");
      if (hasInternalKid && depthFromLeaves(t) >= 2) return true;
      return kids.some(hasSuperSession);
    }
    expect(hasSuperSession(tree!)).toBe(true);
  });
});

describe("cohesion penalty function", () => {
  it("dp-cohesion-penalty-active: large internal gap incurs > 0 penalty, tight cluster pays 0", () => {
    // The cohesion penalty is a depth>0 cost (day root is exempt). Test the
    // pure function: 10 atoms spanning a 4-hour gap should pay non-zero
    // penalty, while 10 atoms with only 60s inter-atom gaps pay 0.
    //
    // This is what makes a "1-of-10 forced super-cluster" expensive: if
    // some non-root path tried to wrap all 10 under one cluster spanning
    // the 4h gap, the penalty would push the optimizer toward splitting.
    const tightAtoms = makeAtoms([0, 60, 120, 180, 240, 300, 360, 420, 480, 540]);
    expect(cohesionPenalty(tightAtoms, 0, tightAtoms.length - 1)).toBe(0);

    const splitAtoms = makeAtoms([0, 60, 120, 180, 240, 240 + 14400, 240 + 14460, 240 + 14520, 240 + 14580, 240 + 14640]);
    const penalty = cohesionPenalty(splitAtoms, 0, splitAtoms.length - 1);
    expect(penalty).toBeGreaterThan(0);

    // Sanity: penalty grows with the gap. A 1-hour gap should pay less
    // than a 4-hour gap.
    const oneHourGap = makeAtoms([0, 60, 120, 180, 240, 240 + 3600, 240 + 3660, 240 + 3720, 240 + 3780, 240 + 3840]);
    expect(cohesionPenalty(oneHourGap, 0, oneHourGap.length - 1)).toBeGreaterThan(0);
    expect(cohesionPenalty(oneHourGap, 0, oneHourGap.length - 1)).toBeLessThan(penalty);

    // And: penalty is 0 below the threshold. 9-minute gaps stay under
    // COHESION_THRESHOLD_SEC (600s = 10 min).
    const subThreshold = makeAtoms([0, 60, 120, 180, 240, 240 + (COHESION_THRESHOLD_SEC - 60)]);
    expect(cohesionPenalty(subThreshold, 0, subThreshold.length - 1)).toBe(0);
  });
});

describe("computeDayTree — hard cap", () => {
  it("dp-hard-cap: 12 atoms (one over the cap) must produce at least one nested cluster", () => {
    // K=12 is infeasible (clusterCost returns Infinity). The day root must
    // split somewhere, creating at least one internal sub-cluster. With
    // uniform 60s spacing there's no preferred boundary — the optimizer
    // picks the cheapest feasible K (typically K=3: two singletons + one
    // size-10 sub-cluster).
    const atoms = makeAtoms(Array.from({ length: 12 }, (_, i) => i * 60));
    const tree = computeDayTree(atoms);
    expect(tree).not.toBeNull();
    expect(tree!.children!.length).toBeLessThanOrEqual(MAX_CLUSTER_SIZE);
    expect(tree!.children!.some((c) => c.kind === "internal")).toBe(true);
    expect(countLeaves(tree!)).toBe(12);
    expect(depthFromLeaves(tree!)).toBeGreaterThanOrEqual(2);
    // Direct sanity on `clusterCost`: K=12 must be infinite per the locked
    // hard cap, otherwise this test's premise is wrong.
    expect(clusterCost(12)).toBe(Infinity);
    expect(clusterCost(MAX_CLUSTER_SIZE)).toBeLessThan(Infinity);
  });
});

describe("computeDayTree — empty day", () => {
  it("dp-empty-day: empty atoms array returns null", () => {
    expect(computeDayTree([])).toBeNull();
  });
});

describe("optDayRoot — day root exempt from cluster cost", () => {
  it("dp-day-root-exempt: 5-atom flat day pays 0 cluster cost (only boundary reward subtracted)", () => {
    // The day root is depth 0, exempt from clusterCost + cohesionPenalty.
    // A 5-atom flat day produces K=5 at the root with all leaves, so:
    //   - no sub-clusters → clusterCount=0, clusterCostSum=0
    //   - 4 inter-atom boundary rewards subtracted → cost <= 0
    // Singletons are leaves (not wrapped), so they pay 0 cluster cost too.
    const atoms = makeAtoms([0, 60, 120, 180, 240]);
    const memo: DPMemo = { best: new Map() };
    const result = optDayRoot(atoms, memo);

    // The day root contributes 0 to clusterCount even though it IS a
    // cluster — that's the exemption.
    expect(result.clusterCount).toBe(0);
    // No paid cluster wrappers at all — only the exempt root, which doesn't
    // get added to clusterCostSum.
    expect(result.clusterCostSum).toBe(0);
    // Boundary rewards are subtracted from cost; with no clusters paid,
    // cost is <= 0.
    expect(result.cost).toBeLessThanOrEqual(0);
    expect(result.boundaryRewardSum).toBeGreaterThan(0);
    // The returned tree is what computeDayTree returns.
    expect(result.tree.kind).toBe("internal");
    expect(result.tree.children?.length).toBe(5);
  });
});
