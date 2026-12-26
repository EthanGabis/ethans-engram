import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "./build-index.ts";
import { drainVectors } from "./drain-vectors.ts";
import { loadAllVectors, vectorCount } from "../db/lego-vectors.ts";

function tmpDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (coord TEXT PRIMARY KEY, grain TEXT, start_ts INT, end_ts INT, state TEXT, summary TEXT, content TEXT, updated_ts INT)`);
  return db;
}
const insLego = (db: Database, coord: string, summary: string, dayN: number, state = "done") =>
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,updated_ts) VALUES (?, 'atom', ?, ?, ?, ?, 0)`).run(coord, dayN * 86400, dayN * 86400, state, summary);
const mockEmbed = async (texts: string[], _kind: "query" | "doc") =>
  texts.map((t) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; });
const dayOf = (ts: number) => String(Math.floor(ts / 86400));
const opts = { embed: mockEmbed, dayOf, batch: 64 };

test("drain embeds only new/stale legos; new node gets a baseline; existing baselines grow", async () => {
  const db = tmpDb();
  insLego(db, "A", "alpha topic", 1); insLego(db, "B", "beta topic", 2);
  await buildIndex(db, opts);
  const nA0 = loadAllVectors(db).get("A")!.baseline.n;

  insLego(db, "C", "gamma topic", 3); // a NEW lego arrives
  const r = await drainVectors(db, opts);
  expect(r.embedded).toBe(1);       // only C
  expect(r.updated).toBe(2);        // A and B baselines folded C in
  expect(vectorCount(db)).toBe(3);
  const after = loadAllVectors(db);
  expect(after.get("C")!.baseline.n).toBeGreaterThan(0); // C calibrated against A,B
  expect(after.get("A")!.baseline.n).toBe(nA0 + 1);      // C folded into A (cross-day)
});

test("drain is a no-op when nothing is stale", async () => {
  const db = tmpDb();
  insLego(db, "A", "x", 1); insLego(db, "B", "y", 2);
  await buildIndex(db, opts);
  expect(await drainVectors(db, opts)).toEqual({ embedded: 0, updated: 0 });
});

test("changed summary → re-embedded", async () => {
  const db = tmpDb();
  insLego(db, "A", "original", 1); insLego(db, "B", "other", 2);
  await buildIndex(db, opts);
  db.query(`UPDATE legos SET summary='CHANGED text' WHERE coord='A'`).run();
  const r = await drainVectors(db, opts);
  expect(r.embedded).toBe(1); // A re-embedded
});

test("max caps the work per call", async () => {
  const db = tmpDb();
  for (let i = 0; i < 5; i++) insLego(db, "L" + i, "topic " + i, i);
  const r = await drainVectors(db, { ...opts, max: 2 });
  expect(r.embedded).toBe(2);
  expect(vectorCount(db)).toBe(2);
});

test("aborts (throws) when the embedder dim changes — no NaN poisoning of existing baselines", async () => {
  const db = tmpDb();
  insLego(db, "A", "alpha topic", 1); insLego(db, "B", "beta topic", 2);
  await buildIndex(db, opts); // corpus built at dim 3 (mockEmbed)
  insLego(db, "C", "gamma topic", 3);
  const embed5 = async (texts: string[]) => texts.map(() => [1, 2, 3, 4, 5]); // 5-dim
  await expect(drainVectors(db, { embed: embed5, dayOf })).rejects.toThrow(/dim changed/);
  // existing baselines untouched (no partial poisoning before the throw)
  expect(vectorCount(db)).toBe(2);
});
