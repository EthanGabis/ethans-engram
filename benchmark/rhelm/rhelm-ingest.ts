#!/usr/bin/env bun
// rhelm-ingest.ts — costume ONE RHELM character's heterogeneous history → its own SANDBOX engram
// DB via the normal insertEvent() path. NO narration here (daemon catchup narrates afterwards).
// Each character is an independent shared corpus → its own DB (narrate once, eval many QA).
//
//   ENGRAM_ORCHESTRATOR=1 ENGRAM_TZ=UTC RHELM_CHAR=David_R._Ellis bun benchmark/rhelm/rhelm-ingest.ts
//   env: RHELM_DATA=<rhelm/data dir>  RHELM_CHAR=<character>  RHELM_DB=<override>
import { openDb, insertEvent, dbStats } from "../../src/db";
import { fmtLocal } from "../../src/clock";
import { costumeCharacter } from "./rhelm-costume";
import { join } from "node:path";
import { homedir } from "node:os";
import { rmSync, existsSync } from "node:fs";

const ROOT = process.env.RHELM_DATA ?? join(homedir(), ".engram-rag-pilot", "rhelm", "data");
const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
if (!existsSync(join(ROOT, "conversations", CHAR))) { console.error(`[rhelm-ingest] no data for ${CHAR} under ${ROOT}`); process.exit(1); }

const { events, stats } = costumeCharacter(ROOT, CHAR);
const DB = process.env.RHELM_DB ?? join(homedir(), ".engram-rag-pilot", `rhelm-${CHAR}.db`);
if (DB.includes(join(".engram", "engram.db")) || DB.endsWith("/engram.db")) { console.error(`[rhelm-ingest] REFUSING prod (${DB})`); process.exit(1); }
if (process.env.ENGRAM_ORCHESTRATOR === "0") { console.error("[rhelm-ingest] REFUSING: ENGRAM_ORCHESTRATOR=0 skips placeholders"); process.exit(1); }
if (!events.length) { console.error("[rhelm-ingest] 0 events; aborting"); process.exit(1); }

for (const s of [DB, `${DB}-wal`, `${DB}-shm`]) if (existsSync(s)) rmSync(s);

console.log(`[rhelm-ingest] char=${CHAR} charEmail=${stats.charEmail}`);
console.log(`[rhelm-ingest] convTurns=${stats.convTurns} emails=${stats.emails} docs=${stats.docs}→${stats.docSections} note-sections | events=${stats.events}`);
console.log(`[rhelm-ingest] span ${fmtLocal(stats.span[0])} → ${fmtLocal(stats.span[1])}`);
console.log(`[rhelm-ingest] DB=${DB}`);

const db = openDb(DB);
let n = 0;
for (const e of events) { insertEvent(db, e, { cascade: true }); if (++n % 1000 === 0) console.log(`[rhelm-ingest] inserted ${n}/${events.length}`); }
const s = dbStats(db);
db.close();
console.log(`[rhelm-ingest] placeholders: legos=${s.legos} days=${s.days} weeks=${s.weeks}`);
console.log(`[rhelm-ingest] ── NEXT: audit (free) then narrate (daemon catchup, lead-only).`);
