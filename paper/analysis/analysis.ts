// Recomputes the numbers in the paper that benchmark/rhelm/score.ts does not print.
//   bun paper/analysis/analysis.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let seed = 1;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pick = <T>(xs: T[]) => xs[Math.floor(random() * xs.length)]!;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
/** 95% percentile interval over 10,000 resamples. */
function interval(draw: () => number): string {
  const xs = Array.from({ length: 10_000 }, draw).sort((a, b) => a - b);
  return `${xs[250]!.toFixed(1)}–${xs[9749]!.toFixed(1)}`;
}
const csv = (file: string) => {
  const [head, ...rows] = readFileSync(join(import.meta.dir, file), "utf8").trim().split("\n").map((l) => l.split(","));
  return rows.map((r) => Object.fromEntries(head!.map((h, i) => [h, r[i]!])));
};

interface Row { col: string; acc: number; character: string }
const results = join(import.meta.dir, "../../benchmark/rhelm/results");
const rows: Row[] = readdirSync(results).flatMap((dir) =>
  readFileSync(join(results, dir, "results.jsonl"), "utf8").trim().split("\n")
    .map((l) => ({ ...JSON.parse(l), character: dir.split("-")[0]! })));
const score = (name: string, xs: Row[]) =>
  console.log(`${name.padEnd(34)} ${sum(xs.map((r) => r.acc))}/${xs.length} = ${((100 * sum(xs.map((r) => r.acc))) / xs.length).toFixed(1)}%`);
const trick = (r: Row) => r.col === "HL" || r.col === "MI";
score("RHELM, all questions", rows);
score("trick questions (HL, MI)", rows.filter(trick));
score("all other types", rows.filter((r) => !trick(r)));
const characters = [...new Set(rows.map((r) => r.character))];
for (const c of characters) score(`  character ${c}`, rows.filter((r) => r.character === c));
score("without Ellis (run folder david)", rows.filter((r) => r.character !== "david"));
const byCharacter = characters.map((c) => rows.filter((r) => r.character === c).map((r) => r.acc));
console.log("95% interval, resampling characters:", interval(() => {
  const s = characters.map(() => pick(byCharacter));
  return (100 * sum(s.map(sum))) / sum(s.map((x) => x.length));
}));
const codes = csv("hallucination-sample.csv").map((r) => r.code!);
for (const c of new Set(codes)) console.log(`hallucination failures coded '${c}': ${codes.filter((x) => x === c).length}/50`);
