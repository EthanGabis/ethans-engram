import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { priorSiblingHeadline, PRIOR_CONTEXT_MAX_GAP_SEC } from "../../src/narrate/prior-sibling";
import { narrateAtomGrain } from "../../src/narrate/narrate-atom-grain";
import { upsertLego } from "../../src/db";
import type { Atom, Event, Lego } from "../../src/types";

// Phase 3 (2026-06-02) — prior-sibling context for the atom grain.
//   priorSiblingHeadline(db, {source, scopeKey, beforeTs}) → the previous DONE
//   atom's headline in the SAME source+scope, iff within the recency bound.
//   Wired as the default `context` inside narrateAtomGrain (atoms only).

const SCHEMA = readFileSync("src/db/schema.sql", "utf-8");
const T0 = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000);

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  return db;
}

/** Insert a DONE atom lego with the given source/scope/summary at [start,end]. */
function putAtom(
  db: Database,
  o: { coord: string; source: string; scope: string | null; start: number; end: number; summary: string; state?: string },
): void {
  const lego: Lego = {
    coord: o.coord,
    grain: "atom",
    start_ts: o.start,
    end_ts: o.end,
    state: (o.state ?? "done") as Lego["state"],
    stats: { source: o.source, scope_key: o.scope, event_count: 1, event_ids: [], voice: "active" } as any,
    subjects: [],
    timeline: "",
    content: "body",
    summary: o.summary,
  };
  upsertLego(db, lego);
}

describe("priorSiblingHeadline — scope + recency", () => {
  it("returns '' when there is no earlier atom in scope", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "first" });
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 })).toBe("");
  });

  it("returns the previous done atom's headline in the same source+scope", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "set up the queue-timing fix" });
    const got = priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 + 300 });
    expect(got).toBe("set up the queue-timing fix");
  });

  it("does NOT cross scope_key boundaries (different conversation)", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "OTHER", start: T0, end: T0 + 60, summary: "different session" });
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 + 300 })).toBe("");
  });

  it("does NOT cross source boundaries even with a colliding scope value", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "gmail", scope: "s1", start: T0, end: T0 + 60, summary: "a chat message" });
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 + 300 })).toBe("");
  });

  it("excludes self (strict start_ts <)", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-self", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "me" });
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 })).toBe("");
  });

  it("skips an empty-summary prior and uses the most recent atom that has content", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "has content" });
    putAtom(db, { coord: "A-b", source: "claude", scope: "s1", start: T0 + 120, end: T0 + 180, summary: "" });
    const got = priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 + 300 });
    expect(got).toBe("has content");
  });

  it("ignores non-done priors", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "still dirty", state: "dirty" });
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: T0 + 300 })).toBe("");
  });

  it("RESETS when the idle gap exceeds the recency bound (stale prior)", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-a", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "morning work" });
    const afternoon = T0 + 60 + PRIOR_CONTEXT_MAX_GAP_SEC + 1; // just past the bound
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: afternoon })).toBe("");
    // ...but within the bound it still chains.
    const within = T0 + 60 + PRIOR_CONTEXT_MAX_GAP_SEC - 1;
    expect(priorSiblingHeadline(db, { source: "claude", scopeKey: "s1", beforeTs: within })).toBe("morning work");
  });

  it("returns '' for atomic sources (null/empty scope_key)", () => {
    const db = freshDb();
    putAtom(db, { coord: "A-cal", source: "calendar", scope: null, start: T0, end: T0 + 60, summary: "a meeting" });
    expect(priorSiblingHeadline(db, { source: "calendar", scopeKey: null, beforeTs: T0 + 300 })).toBe("");
    expect(priorSiblingHeadline(db, { source: "calendar", scopeKey: "", beforeTs: T0 + 300 })).toBe("");
  });
});

describe("narrateAtomGrain — feeds the computed prior as CONTEXT (integration)", () => {
  const ev = (start: number): Event[] => [
    { id: 1, ts: start, source: "claude", type: "user_said", active: true, payload: { sessionId: "s1", text: "ok do it" }, subjects: [] },
  ];
  const atomAt = (start: number): Atom => ({
    coord: `A-${start}`, source: "claude", scope_key: "s1", start_ts: start, end_ts: start + 30,
    event_ids: [1], voice: "active", state: "closed",
  });

  it("injects a CONTEXT block carrying the prior atom's headline", async () => {
    const db = freshDb();
    putAtom(db, { coord: "A-prior", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "drove the queue-timing fix to PR #482" });

    let captured = "";
    await narrateAtomGrain(db, atomAt(T0 + 300), ev(T0 + 300), {
      callOllamaOverride: async (_sys: string, user: string) => {
        captured = user;
        return { ok: true, result: { raw: '{"summary":"continued the fix","cite":"#1"}', ms: 1, loadDurationMs: 0, evalCount: 1, promptEvalCount: 1 } } as any;
      },
    });
    expect(captured).toContain("CONTEXT:");
    expect(captured).toContain("drove the queue-timing fix to PR #482");
  });

  it("an explicit context:'' overrides the DB default (no CONTEXT block)", async () => {
    const db = freshDb();
    putAtom(db, { coord: "A-prior", source: "claude", scope: "s1", start: T0, end: T0 + 60, summary: "should NOT appear" });

    let captured = "";
    await narrateAtomGrain(db, atomAt(T0 + 300), ev(T0 + 300), {
      context: "",
      callOllamaOverride: async (_sys: string, user: string) => {
        captured = user;
        return { ok: true, result: { raw: '{"summary":"x","cite":"#1"}', ms: 1, loadDurationMs: 0, evalCount: 1, promptEvalCount: 1 } } as any;
      },
    });
    expect(captured).not.toContain("CONTEXT:");
    expect(captured).not.toContain("should NOT appear");
  });
});
