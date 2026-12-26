// three-signal fusion: the token-FTS floor (☆) — probe-validated on the RHELM v2 family.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "./build-index.ts";
import { renderHeatfind } from "./query.ts";

function tmpDb(withFts = true): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (coord TEXT PRIMARY KEY, grain TEXT, start_ts INT, end_ts INT, state TEXT, summary TEXT, content TEXT, parent_coord TEXT, stats TEXT, updated_ts INT)`);
  if (withFts) db.run(`CREATE VIRTUAL TABLE legos_fts USING fts5(coord UNINDEXED, grain UNINDEXED, summary, content, tokenize='unicode61 remove_diacritics 2')`);
  return db;
}
const insLego = (db: Database, coord: string, summary: string, dayN: number, content = "") => {
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,stats,updated_ts) VALUES (?, 'atom', ?, ?, 'done', ?, ?, NULL, NULL, 0)`)
    .run(coord, dayN * 86400, dayN * 86400, summary, content);
  try { db.query(`INSERT INTO legos_fts (coord,grain,summary,content) VALUES (?, 'atom', ?, ?)`).run(coord, summary, content); } catch {}
};
const vecOf = (t: string) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; };
const mockEmbed = async (texts: string[], _k: "query" | "doc") => texts.map(vecOf);
const buildOpts = { embed: mockEmbed, dayOf: (ts: number) => String(Math.floor(ts / 86400)) };
const plain = { displayCoord: (c: string) => c, redactFn: (t: string) => t };

// the probe's canonical failure: query words match the atom, embedder ranks it cold, no full-phrase ★.
test("☆ floor: a word-match atom the embedder ranked cold is guaranteed a row", async () => {
  const db = tmpDb();
  insLego(db, "Asoup", "morning meal was leftover lentil soup", 1);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated office topic " + i, i);
  await buildIndex(db, buildOpts);
  // query "first meal": not a substring of the atom (no ★), embed vector matches an unrelated decoy
  const out = await renderHeatfind(db, "first meal", { ...plain, embed: async () => [vecOf("unrelated office topic 7")] });
  expect(out).toContain("Asoup");
  expect(out).toMatch(/☆ Asoup/);
  expect(out).not.toMatch(/★ Asoup/); // word match, not exact-phrase match
});

test("☆ floor: never evicts a ranked row (append-within-cap)", async () => {
  const db = tmpDb();
  insLego(db, "Hot1", "quarterly budget review meeting", 1);
  insLego(db, "Ameal", "meal prep with lentil soup", 2);
  for (let i = 3; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "budget meal", { ...plain, embed: async () => [vecOf("quarterly budget review meeting")] });
  expect(out).toContain("Hot1"); // the embedding winner survives the floor append
  expect(out).toContain("Ameal"); // and the word-match is floored in
  expect(out.split("\n").filter((l) => / heat /.test(l)).length).toBeLessThanOrEqual(16); // MAX cap respected
});

test("☆ floor: cold-abstain banner suppressed when the floor has a hit", async () => {
  const db = tmpDb();
  insLego(db, "Alentil", "cooked a big pot of lentil curry", 1);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  // embedder finds NOTHING (vector matches no doc) → selection abstains; the floor still serves the word match
  const out = await renderHeatfind(db, "lentil recipe", { ...plain, embed: async () => [[9, 9, 9]] });
  expect(out).not.toContain("no strong keyword match");
  expect(out).toMatch(/☆ Alentil/);
});

test("☆ floor: absent legos_fts table → no crash, engine degrades to two signals", async () => {
  const db = tmpDb(false);
  insLego(db, "Asoup", "morning meal was leftover lentil soup", 1);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "first meal", { ...plain, embed: async () => [vecOf("unrelated topic 7")] });
  expect(typeof out).toBe("string"); // renders fine
  expect(out).not.toMatch(/^☆ /m); // just no floor rows (the legend still mentions ☆)
});

test("☆ floor: respects the query window — an out-of-window word match stays out", async () => {
  const db = tmpDb();
  insLego(db, "Afar", "annual lentil harvest festival", 40); // outside the window
  for (let i = 1; i < 30; i++) insLego(db, "L" + i, "unrelated topic " + i, i % 3 + 1);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "lentil festival", {
    ...plain, embed: async () => [vecOf("unrelated topic 7")],
    window: { start: 0, end: 3 * 86400, label: "w" },
  });
  expect(out).not.toContain("Afar");
});

test("★ beats ☆: a full-phrase exact match is flagged ★ only, never double-listed", async () => {
  const db = tmpDb();
  insLego(db, "Aexact", "note about the lentil soup recipe from grandma", 1);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "lentil soup", { ...plain, embed: async () => [vecOf("unrelated topic 7")] });
  expect(out).toMatch(/★ Aexact/);
  expect(out.split("Aexact").length).toBe(2); // exactly one row mentions it
});
