import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "./build-index.ts";
import { renderHeatfind, heatfindIndexed } from "./query.ts";
import { chunkText } from "./chunk.ts";

function tmpDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (coord TEXT PRIMARY KEY, grain TEXT, start_ts INT, end_ts INT, state TEXT, summary TEXT, content TEXT, parent_coord TEXT, stats TEXT, updated_ts INT)`);
  return db;
}
const insLego = (db: Database, coord: string, summary: string, dayN: number, source?: string) =>
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,stats,updated_ts) VALUES (?, 'atom', ?, ?, 'done', ?, '', NULL, ?, 0)`)
    .run(coord, dayN * 86400, dayN * 86400, summary, source ? JSON.stringify({ source }) : null);
const vecOf = (t: string) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; };
const mockEmbed = async (texts: string[], _k: "query" | "doc") => texts.map(vecOf);
const buildOpts = { embed: mockEmbed, dayOf: (ts: number) => String(Math.floor(ts / 86400)) };

test("heatfindIndexed: false on empty, true after build", async () => {
  const db = tmpDb();
  expect(heatfindIndexed(db)).toBe(false);
  insLego(db, "A", "alpha topic", 1); insLego(db, "B", "beta topic", 2);
  await buildIndex(db, buildOpts);
  expect(heatfindIndexed(db)).toBe(true);
});

test("renderHeatfind: wires score→select→render→redact (injected displayCoord/redact)", async () => {
  const db = tmpDb();
  for (let i = 0; i < 25; i++) insLego(db, "L" + i, "topic number " + i, i);
  await buildIndex(db, buildOpts);
  const out = await renderHeatfind(db, "topic number 7", {
    embed: async (_t: string[]) => [vecOf("topic number 7")], // matches L7's doc vector
    displayCoord: (c) => c,
    redactFn: (t) => t + "\n[REDACTED]",
  });
  expect(typeof out).toBe("string");
  expect(out).toContain('heatmap for "topic number 7"');
  expect(out.endsWith("[REDACTED]")).toBe(true); // redact ran on the final output
});

test("section-grain: a chunked (coord#idx) index is queryable, finds the atom, and never leaks a chunk key", async () => {
  const db = tmpDb();
  const longTopic = Array.from({ length: 15 }, (_, i) => `Paragraph ${i} concerns migratory seabirds nesting along the northern coastal cliffs.`).join(" ");
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,updated_ts) VALUES ('Aseabird','atom',?,?,'done','seabird field notes',?,NULL,0)`).run(86400, 86400, longTopic);
  for (let i = 1; i < 60; i++) insLego(db, "L" + i, "unrelated office topic " + i, i + 1); // corpus on other days
  process.env.ENGRAM_CHUNK_MAX = "90";
  try { await buildIndex(db, buildOpts); } finally { delete process.env.ENGRAM_CHUNK_MAX; }
  const out = await renderHeatfind(db, "seabird field notes", {
    embed: async () => [vecOf("seabird field notes\n" + chunkText(longTopic, 90)[0]!)], // == Aseabird#0's doc vector → cos 1 → hottest
    displayCoord: (c) => c,
    redactFn: (t) => t,
  });
  expect(out).toContain('heatmap for "seabird field notes"'); // no crash on a multi-vector-per-atom index
  expect(out).toContain("Aseabird"); // the atom surfaces (its hottest chunk matched, pooled by min-p)
  expect(out).not.toMatch(/#\d/); // chunk keys (coord#idx) are pooled away — never shown to the agent
});

test("source filter (find \"x\" in mail) → only that-source atoms appear; look-alikes in other sources are excluded", async () => {
  const db = tmpDb();
  // Gmail1 (email) and Chat1 (a look-alike chat) share the SAME words → both match the query; SAME day so they're
  // excluded from each other's self-null baseline (else identical cross-day vectors pin each other's p and trip abstain).
  insLego(db, "Gmail1", "dinner reschedule apology", 1, "gmail");
  insLego(db, "Chat1", "dinner reschedule apology", 1, "claude");
  for (let i = 3; i < 50; i++) insLego(db, "X" + i, "unrelated topic " + i, i, i % 2 ? "gmail" : "claude"); // corpus across many days
  await buildIndex(db, buildOpts);
  const embed = async () => [vecOf("dinner reschedule apology")]; // matches BOTH Gmail1 and Chat1 equally
  const unfiltered = await renderHeatfind(db, "reschedule dinner", { embed, displayCoord: (c) => c, redactFn: (t) => t });
  expect(unfiltered).toContain("Chat1"); // without the filter the chat decoy is in play
  const filtered = await renderHeatfind(db, "reschedule dinner", { embed, displayCoord: (c) => c, redactFn: (t) => t, source: "gmail" });
  expect(filtered).toContain("Gmail1"); // the email surfaces
  expect(filtered).not.toContain("Chat1"); // the claude look-alike is excluded by `in mail`
});

test("grain filter (in days) → the atom-grain lexical layer is empty, no phantom 'exact matches' footer", async () => {
  const db = tmpDb();
  // an atom whose verbatim text EXACTLY contains the query term — would be an exact (★) hit on an unfiltered/in-atoms search
  db.query(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,stats,updated_ts) VALUES ('At1','atom',?,?,'done','lumbar note','switched to a lumbar support chair',NULL,?,0)`).run(86400, 86400, JSON.stringify({ source: "claude" }));
  db.run(`INSERT INTO legos (coord,grain,start_ts,end_ts,state,summary,content,parent_coord,stats,updated_ts) VALUES ('Day1','day',${2 * 86400},${2 * 86400},'done','a day summary','',NULL,NULL,0)`);
  for (let i = 3; i < 30; i++) insLego(db, "A" + i, "topic " + i, i);
  await buildIndex(db, buildOpts);
  // `in days` → grain='day'. The exact-match layer scans grain='atom'; with the grainSql fix it must come back EMPTY
  // for a non-atom grain, else renderHeat counts atom hits the day-only view can never render → it SUPPRESSES the
  // cold-abstain banner (line `abstain && exact.size===0`) and fires a misleading "N matches in all" footer.
  const out = await renderHeatfind(db, "lumbar support chair", { embed: async () => [vecOf("nothing matches the day")], displayCoord: (c) => c, redactFn: (t) => t, grain: "day" });
  expect(out).toContain("no strong keyword match"); // abstain banner shows → proves exact.size===0 (the atom hit was filtered out)
  expect(out).not.toContain("matches in all"); // no phantom "1 exact … matches in all" footer counting an unrenderable atom
});
