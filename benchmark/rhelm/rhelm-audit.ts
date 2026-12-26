#!/usr/bin/env bun
// rhelm-audit.ts — ingest-fidelity gate BEFORE narration (free, no LLM). Re-costumes the character
// deterministically and reconciles: costume events == raw_events == atom-covered (zero silent
// drops), per-source coverage, and VERBATIM full-text (incl the longest note section → proves
// section-chunking kept full content at ingest).
import { Database } from "bun:sqlite";
import { costumeCharacter } from "./rhelm-costume";
import { join } from "node:path";
import { homedir } from "node:os";

const ROOT = process.env.RHELM_DATA ?? join(homedir(), ".engram-rag-pilot", "rhelm", "data");
const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
const DB = process.env.RHELM_DB ?? join(homedir(), ".engram-rag-pilot", `rhelm-${CHAR}.db`);
const ok = (b: boolean) => (b ? "✅" : "❌");

const { events } = costumeCharacter(ROOT, CHAR);
const evBySrc: Record<string, number> = {};
for (const e of events) evBySrc[e.source] = (evBySrc[e.source] || 0) + 1;

const db = new Database(DB, { readonly: true });
const rawN = (db.query("SELECT count(*) c FROM raw_events").get() as any).c;
const rawBySrc: Record<string, number> = {};
for (const r of db.query("SELECT source, count(*) c FROM raw_events GROUP BY source").all() as any[]) rawBySrc[r.source] = r.c;

const atoms = db.query("SELECT stats FROM legos WHERE grain='atom'").all() as any[];
const covered = new Set<number>(); let dup = 0;
for (const a of atoms) for (const id of (JSON.parse(a.stats ?? "{}").event_ids ?? [])) { if (covered.has(id)) dup++; covered.add(id); }
const rawRows = db.query("SELECT id, source FROM raw_events").all() as any[];
const uncovered = rawRows.filter((r) => !covered.has(r.id));
const uncBySrc: Record<string, number> = {};
for (const r of uncovered) uncBySrc[r.source] = (uncBySrc[r.source] || 0) + 1;

console.log(`SOURCE events: ${JSON.stringify(evBySrc)} total=${events.length}`);
console.log(`RAW_EVENTS:    ${JSON.stringify(rawBySrc)} total=${rawN}`);
console.log(`ATOMS=${atoms.length} covered=${covered.size} dup=${dup} UNCOVERED=${uncovered.length} ${JSON.stringify(uncBySrc)}`);

console.log(`\nRECONCILE:`);
console.log(`  ${ok(events.length === rawN)} costume events (${events.length}) == raw_events (${rawN})`);
console.log(`  ${ok(rawN === covered.size)} raw_events (${rawN}) == atom-covered (${covered.size})  [no silent drops]`);
console.log(`  ${ok(uncovered.length === 0)} zero uncovered events (${uncovered.length})`);
console.log(`  ${ok(dup === 0)} zero double-covered events (${dup})`);
for (const s of Object.keys(evBySrc)) console.log(`  ${ok(evBySrc[s] === (rawBySrc[s] || 0))} ${s}: costume ${evBySrc[s]} == raw ${rawBySrc[s] || 0}`);

console.log(`\nVERBATIM (full text in raw_events — no ingest truncation):`);
const noteEvents = events.filter((e) => e.source === "note");
const samples: Array<[string, any, string]> = [
  ["claude.text", events.find((e) => e.source === "claude" && e.type === "user_said"), "text"],
  ["gmail.subject", events.find((e) => e.source === "gmail"), "subject"],
  ["gmail.snippet", events.find((e) => e.source === "gmail"), "snippet"],
  ["note.text(longest section)", noteEvents.slice().sort((a, b) => String(b.payload.text).length - String(a.payload.text).length)[0], "text"],
];
for (const [label, e, field] of samples) {
  if (!e) { console.log(`  (no ${label})`); continue; }
  const val = String((e.payload as any)[field] ?? "");
  const hit = (db.query(`SELECT count(*) c FROM raw_events WHERE json_extract(payload,'$.${field}')=?`).get(val) as any).c;
  console.log(`  ${ok(hit > 0)} ${label} (${val.length} chars) — exact full match in raw_events`);
}
db.close();
