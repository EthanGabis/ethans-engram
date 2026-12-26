// Keyword search → WHERE it popped up. Full-text over legos, each hit located
// in the tree by its date-coord + breadcrumb, with a keyword-context snippet.
// Drilling any coord gives the unified view (renderTreeView). Text output.

import type { Database } from "bun:sqlite";
import { searchLegos } from "../db";
import { asofCutoff } from "../clock";
import { legoToDateCoord } from "./tree-coord";
import { breadcrumb } from "./tree-view";
import { redact } from "./redact";

export function renderSearch(db: Database, query: string, limit = 12): string {
  if (!query.trim()) return `usage: engram search "<keyword>"`;
  const cut = asofCutoff();
  const hits = searchLegos(db, query, { limit, ...(cut != null ? { until: cut } : {}) });
  if (hits.length === 0) return `no matches for "${query}".`;

  const out: string[] = [`${hits.length} place${hits.length > 1 ? "s" : ""} "${query}" appears:`, ""];
  let firstCoord = "";
  for (const h of hits) {
    const dc = legoToDateCoord(db, h.coord);
    if (!dc) continue;
    if (!firstCoord) firstCoord = dc;
    out.push(breadcrumb(dc));
    const snip = (h.snippet || h.summary || "").replace(/\s+/g, " ").trim();
    out.push(`    ${snip.length > 130 ? snip.slice(0, 130) + "…" : snip}`, "");
  }
  if (firstCoord) out.push(`→ enter any coord to read it in full, e.g.  engram ${firstCoord}`);
  return redact(out.join("\n"));
}
