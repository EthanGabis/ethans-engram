// v9 SUBSET-DP invariants (2026-06-10). The search chooses boundaries from a
// candidate set instead of forcing the top K-1 gaps, with a dominant-but-finite
// penalty below MIN_CLUSTER_SIZE. These tests pin the properties the change
// was measured on (zero sub-5 clusters on prod data, identical leaf coverage,
// bounded depth, determinism) using synthetic layouts.

import { describe, it, expect } from "bun:test";
import {
  computeDayTree,
  MIN_CLUSTER_SIZE,
  MAX_CLUSTER_SIZE,
  MAX_TREE_DEPTH,
  type AtomInput,
  type DPTree,
} from "../../src/orchestrator/tree-clustering";

const T0 = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
let nextId = 0;
const atom = (ts: number): AtomInput => ({ coord: `A-${nextId++}`, startTs: ts, endTs: ts });

function internalNodes(t: DPTree, isRoot = true): DPTree[] {
  if (t.kind !== "internal" || !t.children) return [];
  const here = isRoot ? [] : [t];
  return here.concat(...t.children.map((c) => internalNodes(c, false)));
}
function leafCoords(t: DPTree): string[] {
  if (t.kind === "leaf") return t.atomCoord ? [t.atomCoord] : [];
  return (t.children ?? []).flatMap(leafCoords);
}
function depthOf(t: DPTree): number {
  if (t.kind !== "internal" || !t.children) return 0;
  return 1 + Math.max(0, ...t.children.map(depthOf));
}

describe("v9 subset-DP tree invariants", () => {
  it("bursty day: every cluster lands in the [MIN..MAX] band (no sub-5)", () => {
    nextId = 0;
    const atoms: AtomInput[] = [];
    for (let b = 0; b < 24; b++) for (let i = 0; i < 6; i++) atoms.push(atom(T0 + b * 300 + i * 15));
    const t = computeDayTree(atoms)!;
    const internals = internalNodes(t);
    expect(internals.length).toBeGreaterThan(0);
    for (const n of internals) {
      expect(n.children!.length).toBeGreaterThanOrEqual(MIN_CLUSTER_SIZE);
      expect(n.children!.length).toBeLessThanOrEqual(MAX_CLUSTER_SIZE);
    }
  });

  it("isolated 3-atom burst between the day's biggest gaps does NOT become a sub-5 cluster", () => {
    nextId = 0;
    const atoms: AtomInput[] = [];
    // morning work block
    for (let i = 0; i < 14; i++) atoms.push(atom(T0 + i * 300));
    // isolated burst at +6h (flanked by the two biggest gaps of the day)
    for (let i = 0; i < 3; i++) atoms.push(atom(T0 + 6 * 3600 + i * 20));
    // evening work block at +12h
    for (let i = 0; i < 14; i++) atoms.push(atom(T0 + 12 * 3600 + i * 300));
    const t = computeDayTree(atoms)!;
    for (const n of internalNodes(t)) {
      expect(n.children!.length).toBeGreaterThanOrEqual(MIN_CLUSTER_SIZE);
    }
  });

  it("a tree always exists — dense uniform day terminates within the depth cap", () => {
    // 600 uniform atoms sits far above the review-found ~204-atom cliff: with
    // top-gap-only candidates, tie-stable sorting peeled ≤16 atoms per level
    // and the depth cap made the WHOLE day infeasible (degenerate multi-atom
    // leaf → silent day corruption). The evenly-spaced candidate floor must
    // keep arbitrarily dense uniform days feasible and shallow.
    nextId = 0;
    const atoms: AtomInput[] = [];
    for (let i = 0; i < 600; i++) atoms.push(atom(T0 + i * 60));
    const t = computeDayTree(atoms);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe("internal");
    expect(leafCoords(t!).length).toBe(600);
    // depthOf counts node levels from the root (root = 1); the DP's depth
    // param starts at 0, so a DP-depth cap of N bounds node levels at N+1.
    expect(depthOf(t!)).toBeLessThanOrEqual(MAX_TREE_DEPTH + 1);
  }, 300_000);

  it("zero-gap atom runs (back-to-back agent bursts) never go infeasible", () => {
    // claude's maxEvents=10 cap splits long sessions into atoms with ZERO
    // inter-atom gaps — the most tie-degenerate input possible. Pre-fix this
    // was wholly infeasible above ~204 atoms (the cliff).
    nextId = 0;
    const atoms: AtomInput[] = [];
    for (let i = 0; i < 300; i++) atoms.push(atom(T0 + i)); // 1s apart, zero gaps after clamp
    const t = computeDayTree(atoms);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe("internal");
    expect(leafCoords(t!).length).toBe(300);
    for (const node of internalNodes(t!)) {
      expect(node.children!.length).toBeLessThanOrEqual(MAX_CLUSTER_SIZE);
    }
  }, 300_000);

  it("leaf coverage is exact — every input atom appears exactly once", () => {
    nextId = 0;
    const atoms: AtomInput[] = [];
    for (let b = 0; b < 10; b++) for (let i = 0; i < 5; i++) atoms.push(atom(T0 + b * 1800 + i * 30));
    const t = computeDayTree(atoms)!;
    const got = leafCoords(t).sort();
    const want = atoms.map((a) => a.coord).sort();
    expect(got).toEqual(want);
  });

  it("deterministic — identical input yields an identical tree", () => {
    nextId = 0;
    const atoms: AtomInput[] = [];
    for (let b = 0; b < 12; b++) for (let i = 0; i < 4; i++) atoms.push(atom(T0 + b * 900 + i * 45));
    const t1 = computeDayTree(atoms.map((a) => ({ ...a })));
    const t2 = computeDayTree(atoms.map((a) => ({ ...a })));
    expect(JSON.stringify(t1)).toBe(JSON.stringify(t2));
  });

  it("tiny day sits flat under the exempt root — no wrapper clusters", () => {
    nextId = 0;
    const atoms = [atom(T0), atom(T0 + 600), atom(T0 + 7200)];
    const t = computeDayTree(atoms)!;
    expect(t.kind).toBe("internal");
    expect(t.children!.length).toBe(3);
    expect(internalNodes(t).length).toBe(0);
  });
});
