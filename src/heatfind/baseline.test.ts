import { expect, test } from "bun:test";
import { buildBaseline, insert, emptyBaseline, p, sigma } from "./baseline.ts";

const pFull = (vals: number[], score: number) => (1 + vals.filter((v) => v >= score).length) / (vals.length + 1);
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const std = (a: number[]) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };

test("small corpus (n < m): kept tail is everything → p EXACT for all scores", () => {
  const vals = [0.1, 0.5, 0.3, 0.9, 0.2];
  const b = buildBaseline(vals, 128);
  expect(b.top.length).toBe(5);
  for (const s of [0.95, 0.9, 0.5, 0.3, 0.15, 0.1, 0.05]) expect(p(b, s)).toBeCloseTo(pFull(vals, s), 10);
});

test("large corpus: p EXACT for every score in the kept top-M (the lossless guarantee)", () => {
  const vals = Array.from({ length: 1000 }, (_, i) => Math.sin(i * 1.3) * 0.5 + 0.5); // deterministic spread in [0,1]
  const M = 128;
  const b = buildBaseline(vals, M);
  expect(b.n).toBe(1000);
  expect(b.top.length).toBe(M);
  const desc = [...vals].sort((a, c) => c - a);
  expect([...b.top].sort((a, c) => c - a)).toEqual(desc.slice(0, M)); // kept = the M largest, exactly
  for (const s of desc.slice(0, M)) expect(p(b, s)).toBeCloseTo(pFull(vals, s), 9); // exact full rank in the tail
  expect(p(b, b.top[0]! - 1e-6)).toBeGreaterThanOrEqual(M / 1001); // just below the tail → body, ≥ M/(n+1)
  expect(p(b, b.top[0]! - 1e-6)).toBeLessThan(1);
});

test("Welford mean/std are exact", () => {
  const vals = Array.from({ length: 500 }, (_, i) => ((i * 37) % 100) / 100);
  const b = buildBaseline(vals, 64);
  expect(b.mu).toBeCloseTo(mean(vals), 9);
  expect(sigma(b)).toBeCloseTo(std(vals), 9);
});

test("streaming insert is order-independent (same mean + same kept top-M)", () => {
  const vals = Array.from({ length: 300 }, (_, i) => Math.cos(i) * 0.5 + 0.5);
  const fwd = buildBaseline(vals, 50);
  const rev = emptyBaseline(50);
  for (let i = vals.length - 1; i >= 0; i--) insert(rev, vals[i]!);
  expect(rev.mu).toBeCloseTo(fwd.mu, 9);
  expect(rev.n).toBe(fwd.n);
  expect([...rev.top].sort((a, c) => a - c)).toEqual([...fwd.top].sort((a, c) => a - c)); // same M largest
});

test("p is monotone non-increasing in score", () => {
  const vals = Array.from({ length: 800 }, (_, i) => ((i * i) % 1000) / 1000);
  const b = buildBaseline(vals, 100);
  const scores = [-0.5, 0, 0.2, 0.4, 0.6, 0.8, 0.99, 1.5];
  for (let i = 1; i < scores.length; i++) expect(p(b, scores[i]!)).toBeLessThanOrEqual(p(b, scores[i - 1]!) + 1e-9);
  expect(p(b, 0.99)).toBeLessThanOrEqual(p(b, 0.1));
});
