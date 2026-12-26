import { expect, test } from "bun:test";
import { select } from "./select.ts";

const scoredOf = (ps: number[]) => ps.map((p, i) => ({ item: i, p }));

test("all-cold (everything ~1.0) → ABSTAIN", () => {
  const ps = Array.from({ length: 200 }, (_, i) => 0.5 + (i % 50) / 100); // 0.5..0.99, median ~0.74
  const r = select(scoredOf(ps));
  expect(r.abstain).toBe(true); // warmest 0.5 ≥ 0.74/10
});

test("clear signal (a few tiny p + bulk ~1.0) → SHOW, ranked low-first", () => {
  const ps = [1e-4, 5e-3, 9e-3, ...Array.from({ length: 300 }, () => 1.0)];
  const r = select(scoredOf(ps));
  expect(r.abstain).toBe(false); // warmest 1e-4 ≪ 1.0/10
  expect(r.ranked[0]!.p).toBe(1e-4);
  expect(r.ranked[1]!.p).toBe(5e-3);
  expect(r.ranked.map((x) => x.p)).toEqual([...ps].sort((a, b) => a - b));
});

test("warm-but-weak (warmest 0.03, median 1.0) → SHOW (leans warm)", () => {
  const ps = [0.03, 0.06, ...Array.from({ length: 100 }, () => 1.0)];
  const r = select(scoredOf(ps));
  expect(r.abstain).toBe(false); // 0.03 < 1.0/10 = 0.1
});

test("boundary: warmest exactly median/10 → ABSTAIN (≥)", () => {
  const ps = [0.1, ...Array.from({ length: 99 }, () => 1.0)]; // median 1.0, warmest 0.1 == 1.0/10
  const r = select(scoredOf(ps));
  expect(r.median).toBe(1.0);
  expect(r.warmest).toBe(0.1);
  expect(r.abstain).toBe(true);
});

test("empty input → ABSTAIN", () => {
  const r = select<number>([]);
  expect(r.abstain).toBe(true);
  expect(r.ranked).toEqual([]);
});

test("ranked preserves items and is sorted ascending by p", () => {
  const r = select([{ item: "a", p: 0.4 }, { item: "b", p: 1e-3 }, { item: "c", p: 0.02 }]);
  expect(r.ranked.map((x) => x.item)).toEqual(["b", "c", "a"]);
});

test("non-finite p (NaN) treated as coldest — never becomes warmest or forces a show", () => {
  // an all-cold bulk + one NaN node (degenerate vector): must still ABSTAIN, and warmest must be a real number.
  const ps = [NaN, ...Array.from({ length: 50 }, () => 0.99)];
  const r = select(scoredOf(ps));
  expect(Number.isFinite(r.warmest)).toBe(true);
  expect(r.warmest).toBe(0.99); // NaN sank to cold (1), real coldest-warm is 0.99
  expect(r.abstain).toBe(true); // NaN did NOT flip abstain to false
});
