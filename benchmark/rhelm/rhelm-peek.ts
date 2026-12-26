#!/usr/bin/env bun
// rhelm-peek.ts — LIVE scoreboard for an in-progress (or finished) rhelm-eval run. Reads the
// appended results.jsonl and prints progress + per-category accuracy vs the published field.
// Read-only, safe to run anytime:  bun benchmark/rhelm/rhelm-peek.ts
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
const OUT = process.env.RHELM_OUT ?? "/tmp/engram-rhelm";
const RESULTS = join(OUT, `rhelm-eval-${CHAR}-results.jsonl`);
const TOTAL = Number(process.env.RHELM_TOTAL ?? 158);
const CATS = ["FC", "TP", "AG", "HL", "MI", "EX", "MX"];
const NAME: Record<string, string> = { FC: "fact", TP: "temporal", AG: "aggreg", HL: "halluc", MI: "mislead", EX: "attach", MX: "mixed" };
const MEM0: Record<string, number> = { FC: 46.4, TP: 29.2, AG: 27.1, HL: 10.2, MI: 3.1, EX: 31.3, MX: 35.7 };

if (!existsSync(RESULTS)) { console.log(`(no results yet at ${RESULTS} — the run hasn't written its first answer)`); process.exit(0); }
const rows = readFileSync(RESULTS, "utf8").trim().split("\n").filter(Boolean).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter((r) => r && !r.err) as any[];  // api-errors (rate-limit) excluded from scoring
if (!rows.length) { console.log("(results file empty)"); process.exit(0); }

const agg: Record<string, { n: number; acc: number }> = {};
for (const r of rows) { const a = (agg[r.col] ??= { n: 0, acc: 0 }); a.n++; a.acc += r.acc; }
console.log(`\n══ rhelm-eval LIVE · ${CHAR} · ${rows.length}/${TOTAL} done (${(100 * rows.length / TOTAL).toFixed(0)}%) ══`);
console.log(`cat       n   engram%   Mem0%    Δ`);
const cs: number[] = [];
for (const c of CATS) {
  const a = agg[c];
  if (!a) { console.log(`${(c + " " + NAME[c]).padEnd(11)}  —  (none yet)`); continue; }
  const p = 100 * a.acc / a.n; cs.push(p); const d = p - (MEM0[c] ?? 0);
  console.log(`${(c + " " + NAME[c]).padEnd(11)} ${String(a.n).padStart(3)}  ${p.toFixed(0).padStart(6)}  ${(MEM0[c] ?? 0).toFixed(0).padStart(6)}  ${(d >= 0 ? "+" : "") + d.toFixed(0)}`);
}
const avg = cs.length ? cs.reduce((x, y) => x + y, 0) / cs.length : 0;
const flat = 100 * rows.reduce((s, r) => s + r.acc, 0) / rows.length;
console.log(`──────────────────────────────────────────`);
console.log(`AVG (mean of categories present): engram ${avg.toFixed(1)}%   |   published: MemGPT 17.3 · Mem0 28.9 · MemU 33.6 · long-ctx 69-73`);
console.log(`flat per-Q accuracy so far: ${flat.toFixed(1)}%   ·   avg turns: ${(rows.reduce((s, r) => s + (r.turns || 0), 0) / rows.length).toFixed(1)}`);
console.log(`last 8: ${rows.slice(-8).map((r) => (r.acc ? "✅" : "❌") + r.col).join(" ")}`);
console.log(`(full per-Q reasoning + engram traces → ${OUT}/rhelm-eval-${CHAR}-traces.md)\n`);
