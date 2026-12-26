import { expect, test } from "bun:test";
import { chunkText } from "./chunk.ts";

const nospace = (s: string) => s.replace(/\s/g, "");

test("short text → one chunk, unchanged", () => {
  expect(chunkText("hello world", 100)).toEqual(["hello world"]);
});

test("empty / whitespace → no chunks", () => {
  expect(chunkText("   ", 100)).toEqual([]);
});

test("lossless — no non-space character is ever dropped or duplicated", () => {
  const t = Array.from({ length: 50 }, (_, i) => `Sentence number ${i} carries a few words here.`).join(" ");
  const cs = chunkText(t, 120);
  expect(cs.length).toBeGreaterThan(1);
  expect(nospace(cs.join(""))).toBe(nospace(t)); // every char preserved, in order
});

test("non-tail chunks respect the MAX bound", () => {
  const t = Array.from({ length: 50 }, (_, i) => `Sentence number ${i} carries a few words here.`).join(" ");
  const cs = chunkText(t, 120);
  for (const c of cs.slice(0, -1)) expect(c.length).toBeLessThanOrEqual(120); // only the merged tail may exceed
});

test("smart cut lands on a sentence end, never mid-word", () => {
  const t = "First sentence here. Second sentence follows on. Third one closes it all out.";
  for (const c of chunkText(t, 40).slice(0, -1)) expect(c).toMatch(/[.!?]$/);
});

test("no seam in window → hard-cut at MAX, still makes progress", () => {
  const cs = chunkText("x".repeat(500), 100); // one long token: no sentence or word seam
  expect(cs.length).toBeGreaterThanOrEqual(5);
  for (const c of cs) expect(c.length).toBeLessThanOrEqual(100);
});

test("a short remainder is merged back, never its own runt vector", () => {
  const t = "Aaaaa bbbbb ccccc ddddd eeeee fffff ggggg hhhhh iiiii. Hi.";
  const cs = chunkText(t, 40);
  expect(cs[cs.length - 1]!.length).toBeGreaterThanOrEqual(40 * 0.34); // tail is not a runt
});
