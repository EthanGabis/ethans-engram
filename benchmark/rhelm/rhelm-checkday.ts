#!/usr/bin/env bun
// rhelm-checkday.ts — exit 0 (printing the latest done DAY summary + a contamination verdict) once
// at least one day has narrated; else exit 1. Used in an until-loop to confirm the container
// identity fix (should say the real persona, not a stale "Yu Xiaowei").
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
const db = new Database(process.env.RHELM_DB ?? join(homedir(), ".engram-rag-pilot", `rhelm-${CHAR}.db`), { readonly: true });
const r = db.query("SELECT coord,summary FROM legos WHERE grain='day' AND state='done' ORDER BY updated_ts DESC LIMIT 1").get() as any;
db.close();
if (r) {
  console.log("DAY_DONE " + r.coord);
  console.log("SUMMARY: " + String(r.summary ?? "").replace(/\s+/g, " ").slice(0, 420));
  // contamination scan: in a 10-character run the realistic leak is ANOTHER persona's identity
  // (a stale user.md / wrong config), so flag every persona surname except this char's own —
  // plus the historic "Xiaowei" LifeBench leftover.
  const SURNAMES: Record<string, string> = {
    "David_R._Ellis": "Ellis", "David_Reyes": "Reyes", "Dr._Alastair_McEwan": "McEwan",
    "Dr._Elena_Markovic": "Markovic", "Dr._Elias_Romero": "Romero", "Dr._Marcus_Ellison": "Ellison",
    "Elena_Morales": "Morales", "Jonas_Richter": "Richter", "Justice_Arvind_Prakash_Mehra": "Mehra",
    "Martin_Keller": "Keller",
  };
  const foreign = Object.entries(SURNAMES).filter(([c]) => c !== CHAR).map(([, s]) => s).concat("Xiaowei");
  const hit = foreign.find((n) => new RegExp(`\\b${n}\\b`, "i").test(String(r.summary ?? "")));
  console.log(hit ? `VERDICT: ❌ CONTAMINATED — foreign persona "${hit}" in the day summary` : "VERDICT: ✅ CLEAN — no foreign persona names");
  process.exit(0);
}
process.exit(1);
