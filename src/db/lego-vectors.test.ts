import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ensureVectorsTable, vectorsTableExists, upsertVector, loadAllVectors, loadQvecs, vectorCount, staleOrMissing, srcHash } from "./lego-vectors.ts";
import { buildBaseline } from "../heatfind/baseline.ts";

function tmpDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (coord TEXT PRIMARY KEY, grain TEXT, start_ts INT, end_ts INT, state TEXT, summary TEXT, updated_ts INT)`);
  return db;
}
const insLego = (db: Database, coord: string, summary: string, state = "done") =>
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,updated_ts) VALUES (?, 'atom', 0,0,?,?,0)`).run(coord, state, summary);

test("lazy create + exists", () => {
  const db = tmpDb();
  expect(vectorsTableExists(db)).toBe(false);
  ensureVectorsTable(db);
  expect(vectorsTableExists(db)).toBe(true);
});

test("upsert + loadAll round-trip (vec + baseline)", () => {
  const db = tmpDb();
  const vec = new Float32Array([0.1, 0.2, 0.3]);
  const qvec = new Float32Array([0.4, 0.5, 0.6]);
  const baseline = buildBaseline([0.5, 0.2, 0.9, 0.1], 8);
  upsertVector(db, { coord: "A", vec, qvec, baseline, dim: 3, srcHash: "h1" });
  const all = loadAllVectors(db);
  expect(all.size).toBe(1);
  const got = all.get("A")!;
  expect([...got.vec]).toEqual([...vec]);
  expect([...loadQvecs(db).get("A")!]).toEqual([...qvec]); // qvec stored, loaded only by the drain (never by loadAllVectors)
  expect(got.dim).toBe(3);
  expect(got.baseline.n).toBe(4);
  expect(got.baseline.mu).toBeCloseTo(baseline.mu, 12);
  expect(got.baseline.top).toEqual([0.1, 0.2, 0.5, 0.9]);
});

test("ON CONFLICT updates in place", () => {
  const db = tmpDb();
  const b = buildBaseline([0.5], 4);
  upsertVector(db, { coord: "A", vec: new Float32Array([1]), qvec: new Float32Array([9]), baseline: b, dim: 1, srcHash: "h1" });
  upsertVector(db, { coord: "A", vec: new Float32Array([2]), qvec: new Float32Array([9]), baseline: b, dim: 1, srcHash: "h2" });
  expect(vectorCount(db)).toBe(1);
  expect([...loadAllVectors(db).get("A")!.vec]).toEqual([2]);
});

test("staleOrMissing: missing → listed; vectored → gone; summary change → listed again", () => {
  const db = tmpDb();
  insLego(db, "A", "hello world");
  insLego(db, "B", "draft", "ready"); // not done → ignored
  expect(staleOrMissing(db).map((x) => x.coord)).toEqual(["A"]); // table absent → all missing
  upsertVector(db, { coord: "A", vec: new Float32Array([1]), qvec: new Float32Array([9]), baseline: buildBaseline([0.1], 4), dim: 1, srcHash: srcHash("hello world") });
  expect(staleOrMissing(db)).toEqual([]); // A current
  db.query(`UPDATE legos SET summary='hello CHANGED' WHERE coord='A'`).run();
  expect(staleOrMissing(db).map((x) => x.coord)).toEqual(["A"]); // hash differs → stale
});
