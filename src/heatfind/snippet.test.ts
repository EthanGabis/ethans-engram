// answer-on-the-map: query-anchored snippets under ★/☆/hottest rows (sized by benchmark/rhelm/mine-v8.py + probe-v8-content.py).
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

// the measured failure: answer buried DEEP in a long doc (past any prefix), reachable only via the query anchor.
test("snippet: gold deep in content surfaces inline under the ☆ row, anchored on the query match", async () => {
  const db = tmpDb();
  const filler = Array.from({ length: 80 }, (_, i) => `Routine agenda item number ${i} about facilities.`).join(" "); // ~4000 chars, positionally unique
  const tail = Array.from({ length: 80 }, (_, i) => `Closing remark number ${i + 100} on logistics.`).join(" ");
  const content = filler + " For document access we recommended keeping files in OneDrive, Google Drive, or Dropbox for redundancy. " + tail;
  insLego(db, "Adoc", "notes on backup planning strategies", 1, content);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated office topic " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "document access recommendation", { ...plain, embed: async () => [vecOf("unrelated office topic 7")] });
  expect(out).toMatch(/☆ Adoc/);        // floor row present (word match, cold vector)
  expect(out).toContain("OneDrive");    // the deep gold is ON the map…
  expect(out).toContain("…");           // …as a trimmed window, not the full doc
  expect(out).not.toContain("item number 0 about"); // the document's OPENING never appears — window is match-anchored, not a prefix
});

test("snippet: chunk anchor — no query token in content, the WINNING chunk's text is served", async () => {
  const db = tmpDb();
  const s1 = "Weekly grocery planning covered produce and pantry restock in detail here at length today. ".repeat(2);
  const s2 = "Piano practice log: worked through the nocturne fingering passages slowly with a metronome. ".repeat(2);
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,updated_ts) VALUES ('Amix','atom',86400,86400,'done','a mixed daily journal entry',?,NULL,0)`).run(s1 + s2);
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  process.env.ENGRAM_CHUNK_MAX = "200";
  try {
    await buildIndex(db, buildOpts);
    // query embeds identical to Amix's SECOND chunk vector (summary+chunk text) → that chunk wins the argmin
    const { chunkText } = await import("./chunk.ts");
    const flat = (s1 + s2).replace(/\s+/g, " ").trim();
    const chunks = chunkText(flat, 200);
    const target = chunks.findIndex((c) => c.includes("nocturne"));
    expect(target).toBeGreaterThan(0);
    const out = await renderHeatfind(db, "zzz qqq", { ...plain, embed: async () => [vecOf("a mixed daily journal entry\n" + chunks[target]!)] });
    expect(out).toContain("Amix");
    expect(out).toContain("nocturne");  // the winning chunk's text, not chunk 0
    expect(out).not.toContain("grocery planning covered"); // chunk-0 text stays off the map
  } finally { delete process.env.ENGRAM_CHUNK_MAX; }
});

test("snippets default ON; ENGRAM_HEATFIND_ATOM_CONTENT=0 disables", async () => {
  const db = tmpDb();
  insLego(db, "Ax", "short note", 1, "the passphrase for the shed lock is turnip");
  for (let i = 2; i < 40; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const on = await renderHeatfind(db, "shed lock", { ...plain, embed: async () => [vecOf("unrelated topic 7")] });
  expect(on).toContain("turnip");       // no env set → passage inline
  process.env.ENGRAM_HEATFIND_ATOM_CONTENT = "0";
  try {
    const off = await renderHeatfind(db, "shed lock", { ...plain, embed: async () => [vecOf("unrelated topic 7")] });
    expect(off).not.toContain("turnip");
  } finally { delete process.env.ENGRAM_HEATFIND_ATOM_CONTENT; }
});

test("content-carrying rows are bounded (MAX_CONTENT_ROWS)", async () => {
  const db = tmpDb();
  for (let i = 0; i < 14; i++) insLego(db, "M" + i, "meeting notes variant " + i, i + 1, "the corridor lighting fixture budget was approved item " + i);
  for (let i = 20; i < 50; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "corridor lighting fixture budget", { ...plain, embed: async () => [vecOf("meeting notes variant 3")] });
  const blocks = out.split("\n").filter((l) => l.includes("corridor lighting fixture budget was approved"));
  expect(blocks.length).toBeGreaterThan(0);
  expect(blocks.length).toBeLessThanOrEqual(8);
});

test("ambiguity guard: 3+ passage rows → verify warning; sparse maps stay clean", async () => {
  const db = tmpDb();
  for (let i = 0; i < 6; i++) insLego(db, "S" + i, "advice session variant " + i, i + 1, "assistant suggested the harborview cafe option " + i);
  for (let i = 20; i < 50; i++) insLego(db, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db, buildOpts);
  const crowded = await renderHeatfind(db, "harborview cafe suggestion", { ...plain, embed: async () => [vecOf("advice session variant 3")] });
  expect(crowded).toContain("passages are candidates, not answers");
  const db2 = tmpDb();
  insLego(db2, "One", "single note", 1, "the harborview cafe closes at nine");
  for (let i = 20; i < 50; i++) insLego(db2, "L" + i, "unrelated topic " + i, i);
  await buildIndex(db2, buildOpts);
  const clean = await renderHeatfind(db2, "harborview cafe", { ...plain, embed: async () => [vecOf("unrelated topic 30")] });
  expect(clean).toContain("closes at nine");
  expect(clean).not.toContain("passages are candidates");
});
