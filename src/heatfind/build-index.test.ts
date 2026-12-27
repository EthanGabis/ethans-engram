import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "./build-index.ts";
import { loadAllVectors, vectorCount } from "../db/lego-vectors.ts";

function tmpDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (coord TEXT PRIMARY KEY, grain TEXT, start_ts INT, end_ts INT, state TEXT, summary TEXT, content TEXT, updated_ts INT)`);
  return db;
}
const insLego = (db: Database, coord: string, summary: string, dayN: number, state = "done") =>
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,updated_ts) VALUES (?, 'atom', ?, ?, ?, ?, 0)`).run(coord, dayN * 86400, dayN * 86400, state, summary);

// deterministic 3-dim "embedding" from the text (no Ollama)
const mockEmbed = async (texts: string[], _kind: "query" | "doc") =>
  texts.map((t) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; });
const dayOf = (ts: number) => String(Math.floor(ts / 86400));

test("buildIndex: embeds all done legos → lego_vectors rows with non-empty baselines", async () => {
  const db = tmpDb();
  insLego(db, "A", "spam filter work", 1);
  insLego(db, "B", "calendar connector", 2);
  insLego(db, "C", "pitch deck slides", 3);
  insLego(db, "D", "draft not done", 4, "ready"); // excluded
  const r = await buildIndex(db, { embed: mockEmbed, dayOf, batch: 2 });
  expect(r.count).toBe(3);
  expect(r.dim).toBe(3);
  expect(vectorCount(db)).toBe(3);
  const all = loadAllVectors(db);
  expect([...all.keys()].sort()).toEqual(["A", "B", "C"]);
  for (const v of all.values()) { expect(v.dim).toBe(3); expect(v.baseline.n).toBeGreaterThan(0); } // cross-day null exists
});

test("buildIndex is idempotent (re-run → same row count, upsert not insert)", async () => {
  const db = tmpDb();
  insLego(db, "A", "alpha", 1); insLego(db, "B", "beta", 2);
  await buildIndex(db, { embed: mockEmbed, dayOf, batch: 64 });
  await buildIndex(db, { embed: mockEmbed, dayOf, batch: 64 });
  expect(vectorCount(db)).toBe(2);
});

test("empty corpus → no rows, no crash", async () => {
  const db = tmpDb();
  const r = await buildIndex(db, { embed: mockEmbed, dayOf });
  expect(r).toEqual({ count: 0, dim: 0 });
  expect(vectorCount(db)).toBe(0);
});

test("ENGRAM_CHUNK_MAX splits an atom's content into coord#idx vectors; unset = single bare-coord vector", async () => {
  const longContent = Array.from({ length: 20 }, (_, i) => `Section ${i} discusses a distinct topic in detail here.`).join(" ");
  const mk = () => {
    const db = tmpDb();
    db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,updated_ts) VALUES ('A','atom',?,?,'done','big note',?,0)`).run(86400, 86400, longContent);
    insLego(db, "B", "short other-day note", 2); // contentless atom + a cross-day node so a baseline exists
    return db;
  };
  const off = mk();
  await buildIndex(off, { embed: mockEmbed, dayOf, batch: 8 });
  expect([...loadAllVectors(off).keys()].sort()).toEqual(["A", "B"]); // no chunks: one vector each

  const on = mk();
  process.env.ENGRAM_CHUNK_MAX = "80";
  try { await buildIndex(on, { embed: mockEmbed, dayOf, batch: 8 }); } finally { delete process.env.ENGRAM_CHUNK_MAX; }
  const keys = [...loadAllVectors(on).keys()];
  expect(keys.filter((k) => k.startsWith("A#")).length).toBeGreaterThan(1); // long content → many chunk vectors
  expect(keys).toContain("B"); // contentless atom stays a single bare-coord vector
  expect(keys).not.toContain("A"); // the bare atom coord is replaced by its chunk keys
});
