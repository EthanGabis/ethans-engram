// Phase 5 T4 — prior-context survives a CLUSTER boundary AND a DAY boundary,
// and a cluster lego is NEVER returned as an atom's prior (validates the
// grain='atom' filter in priorSiblingHeadline).
//
// Uses the REAL narrator (narrateAtomGrain) with callOllamaOverride so the
// HTTP call is faked but prior-context computation, persistence, and stats are
// all real. The walk narrates atoms oldest-first; we reproduce that ordering by
// narrating A then B then C in time order, with each landing state='done' (with
// stats.source/scope_key) before the next narrates — exactly the serial-walk
// invariant. A cluster lego (grain='session', no stats.source/scope_key) is
// seeded between A and B to prove it is skipped as a prior.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { narrateAtomGrain } from "../../src/narrate/narrate-atom-grain";
import { priorSiblingHeadline } from "../../src/narrate/prior-sibling";
import type { Atom, Event } from "../../src/types";

const SCHEMA = readFileSync("src/db/schema.sql", "utf-8");

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  return db;
}

// One claude scope ("s1") spanning two calendar days, atoms ~20min apart so the
// recency bound (6h) never trips. Day 1: 23:30, 23:50 (a cluster boundary
// between them). Day 2: 00:10 (a DAY boundary from the 23:50 atom, gap 20min).
const D1 = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
const A_TS = D1 + 23 * 3600 + 30 * 60;   // day1 23:30
const B_TS = D1 + 23 * 3600 + 50 * 60;   // day1 23:50 (same scope, next cluster)
const C_TS = D1 + 24 * 3600 + 10 * 60;   // day2 00:10 (same scope, next day)

function claudeEvents(ts: number, id: number, text: string): Event[] {
  return [{ id, ts, source: "claude", type: "agent_said", active: true, payload: { sessionId: "s1", text }, subjects: [] }];
}
function claudeAtom(coord: string, ts: number, id: number): Atom {
  return { coord, source: "claude", scope_key: "s1", start_ts: ts, end_ts: ts + 60, event_ids: [id], voice: "active", state: "closed" };
}

const HEADLINE_A = "drove the queue-timing fix";
const HEADLINE_B = "opened PR for the fix";
const HEADLINE_C = "merged the fix after review";

/** A callOllamaOverride that records the user prompt it received and returns a
 *  fixed headline. */
function stub(headline: string, sink: string[]): any {
  return async (_s: string, user: string) => {
    sink.push(user);
    return { ok: true, result: { raw: JSON.stringify({ summary: headline, cite: "#1" }), ms: 1, loadDurationMs: 0, evalCount: 1, promptEvalCount: 1 } };
  };
}

describe("T4 — prior-context across cluster + day boundaries; cluster never the prior", () => {
  it("each successor's prompt carries the predecessor's headline; a cluster lego between two atoms is never the prior", async () => {
    const db = freshDb();

    // --- Narrate A (first in scope → no prior). ---
    const aPrompts: string[] = [];
    const rA = await narrateAtomGrain(db, claudeAtom("A-1", A_TS, 1), claudeEvents(A_TS, 1, "set up the queue-timing fix"), {
      callOllamaOverride: stub(HEADLINE_A, aPrompts),
    });
    expect(rA.ok).toBe(true);
    // A is done with stats.source/scope_key the moment it returns.
    const aRow = db.query(`SELECT state, json_extract(stats,'$.source') src, json_extract(stats,'$.scope_key') sk FROM legos WHERE coord='A-1'`).get() as any;
    expect(aRow.state).toBe("done");
    expect(aRow.src).toBe("claude");
    expect(aRow.sk).toBe("s1");

    // --- Seed a CLUSTER lego whose start_ts falls BETWEEN A and B. It has NO
    //     stats.source/scope_key (clusters never do) — so the grain='atom'
    //     filter must skip it as a prior. ---
    db.prepare(`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, content, summary, stats, updated_ts)
                VALUES ('S-mid', 'session', ?, ?, 'done', 0, 'cluster body', 'CLUSTER SUMMARY should never be a prior', '{"atom_fingerprint":"x"}', strftime('%s','now'))`)
      .run(A_TS + 300, B_TS - 60);

    // Sanity: priorSiblingHeadline for B's slot returns A's headline (not the cluster).
    const priorForB = priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: B_TS });
    expect(priorForB).toBe(HEADLINE_A);
    expect(priorForB).not.toContain("CLUSTER SUMMARY");

    // --- Narrate B (crosses the cluster boundary → prior is A). ---
    const bPrompts: string[] = [];
    const rB = await narrateAtomGrain(db, claudeAtom("A-2", B_TS, 2), claudeEvents(B_TS, 2, "push the fix"), {
      callOllamaOverride: stub(HEADLINE_B, bPrompts),
    });
    expect(rB.ok).toBe(true);
    const bPrompt = bPrompts[0]!;
    expect(bPrompt).toContain("CONTEXT:");
    expect(bPrompt).toContain(HEADLINE_A);            // predecessor's headline
    expect(bPrompt).not.toContain("CLUSTER SUMMARY"); // never the cluster

    // --- Narrate C on the NEXT DAY (crosses the day boundary → prior is B). ---
    const priorForC = priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: C_TS });
    expect(priorForC).toBe(HEADLINE_B);

    const cPrompts: string[] = [];
    const rC = await narrateAtomGrain(db, claudeAtom("A-3", C_TS, 3), claudeEvents(C_TS, 3, "merge it"), {
      callOllamaOverride: stub(HEADLINE_C, cPrompts),
    });
    expect(rC.ok).toBe(true);
    const cPrompt = cPrompts[0]!;
    expect(cPrompt).toContain("CONTEXT:");
    expect(cPrompt).toContain(HEADLINE_B);            // B's headline, across the day boundary
    expect(cPrompt).not.toContain("CLUSTER SUMMARY");
  });
});
