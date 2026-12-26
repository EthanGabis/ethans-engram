// Recomputes every Engram number in benchmark/README.md from the committed result rows.
//   bun run benchmark:score
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface Row { id: string; col: string; acc: number; err: boolean }

const RESULTS = join(import.meta.dir, "results");
const COLUMNS = ["FC", "TP", "AG", "HL", "MI", "EX", "MX"];
const correct = (r: Row) => (r.acc === 1 && r.err !== true ? 1 : 0);
const pct = (rows: Row[]) => (100 * rows.reduce((s, r) => s + correct(r), 0)) / rows.length;

const byRun = new Map<string, Row[]>();
const byQuestion = new Map<string, Row[]>();
for (const dir of readdirSync(RESULTS).sort()) {
  const [character, run] = dir.split("-") as [string, string];
  const rows = readFileSync(join(RESULTS, dir, "results.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  byRun.set(run, [...(byRun.get(run) ?? []), ...rows]);
  for (const r of rows) {
    const key = `${character}/${r.id}`;
    byQuestion.set(key, [...(byQuestion.get(key) ?? []), r]);
  }
}

const all = [...byRun.values()].flat();
console.log(`total    ${all.reduce((s, r) => s + correct(r), 0)}/${all.length} = ${pct(all).toFixed(1)}%   API errors: ${all.filter((r) => r.err).length}`);
for (const [run, rows] of byRun) console.log(`${run}     ${pct(rows).toFixed(1)}%  (${rows.length} questions)`);
for (const col of COLUMNS) {
  const rows = all.filter((r) => r.col === col);
  console.log(`${col}       ${pct(rows).toFixed(1).padStart(4)}%  (${rows.length / byRun.size} questions)`);
}

// 95% interval: resample questions, not rows, because the two runs share questions.
let seed = 1;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const questions = [...byQuestion.values()].map((rows) => rows.reduce((s, r) => s + correct(r), 0) / rows.length);
const means = Array.from({ length: 5000 }, () => {
  let sum = 0;
  for (let i = 0; i < questions.length; i++) sum += questions[Math.floor(random() * questions.length)]!;
  return (100 * sum) / questions.length;
}).sort((a, b) => a - b);
console.log(`95% CI   ${means[125]!.toFixed(1)}–${means[4874]!.toFixed(1)}%  (bootstrap over ${questions.length} questions)`);
const flipped = [...byQuestion.values()].filter((r) => r.length === 2 && correct(r[0]!) !== correct(r[1]!)).length;
console.log(`flips    ${flipped}/${byQuestion.size} questions changed verdict between the two runs`);
