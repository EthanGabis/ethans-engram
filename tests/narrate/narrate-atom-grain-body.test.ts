import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { narrateAtomGrain } from "../../src/narrate/narrate-atom-grain";
import { renderAtomItems } from "../../src/narrate/atom-render";
import type { Atom, Event, UserIdentity } from "../../src/types";

// Task 2.4 — Atom body = deterministic render; LLM = headline only.
//
//   content := unescapeCiteRefs(renderAtomItemsWithMap(...).text, map)
//              (deterministic VERBATIM body — NOT LLM prose), then
//              with leading "#N " event markers stripped (LOCKED 2)
//   summary := the LLM headline (validated by validateHeadline)
//
// The {summary, sentences} parse + resolveAtomCites + cite-coverage retry
// are gone from the body path.

const SCHEMA = readFileSync("src/db/schema.sql", "utf-8");
const BASE_TS = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000); // 2026-05-22

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  return db;
}

function claudeAtom(): { atom: Atom; events: Event[] } {
  const atom: Atom = {
    coord: "A-1",
    source: "claude",
    scope_key: "s1",
    start_ts: BASE_TS,
    end_ts: BASE_TS + 60,
    event_ids: [1, 2],
    voice: "active",
    state: "closed",
  };
  const events: Event[] = [
    { id: 1, ts: BASE_TS, source: "claude", type: "user_said", active: true, payload: { sessionId: "s1", text: "fix the daemon-test failure" }, subjects: [] },
    { id: 2, ts: BASE_TS + 60, source: "claude", type: "agent_said", active: false, payload: { sessionId: "s1", text: "set up tasks for the fix", model: "claude-opus-4-8" }, subjects: [] },
  ];
  return { atom, events };
}

describe("Task 2.4 — atom body is the deterministic render, summary is the headline", () => {
  it("persists content == verbatim render (NOT the LLM prose) and summary == headline", async () => {
    const db = freshDb();
    const { atom, events } = claudeAtom();
    const result = await narrateAtomGrain(db, atom, events, {
      // headline-shaped {summary, cite} response — its prose must NOT become the body.
      callOllamaOverride: async () => ({
        ok: true,
        result: {
          raw: '{"summary":"User asked to fix the daemon-test failure; the agent set up tasks","cite":"#1, #2"}',
          ms: 50, loadDurationMs: 0, evalCount: 100, promptEvalCount: 200,
        },
      }),
    });
    expect(result.ok).toBe(true);

    const row = db.query(`SELECT grain, state, summary, content FROM legos WHERE coord = ?`).get("A-1") as any;
    expect(row.grain).toBe("atom");
    expect(row.state).toBe("done");

    // summary == the LLM headline.
    expect(row.summary).toBe("User asked to fix the daemon-test failure; the agent set up tasks");
    expect(result.summary).toBe("User asked to fix the daemon-test failure; the agent set up tasks");

    // content == deterministic VERBATIM render of the turns — it carries the
    // raw source text of BOTH turns, not the LLM's compressed line.
    expect(row.content).toContain("fix the daemon-test failure");
    expect(row.content).toContain("set up tasks for the fix");
    expect(row.content).not.toContain("the agent set up tasks"); // the LLM headline prose
    expect(result.content).toBe(row.content);
  });

  it("does NOT depend on sentences/cite-coverage: a headline with NO cite still persists", async () => {
    const db = freshDb();
    const { atom, events } = claudeAtom();
    const result = await narrateAtomGrain(db, atom, events, {
      callOllamaOverride: async () => ({
        ok: true,
        result: {
          raw: '{"summary":"User and agent worked the daemon-test fix"}',
          ms: 50, loadDurationMs: 0, evalCount: 100, promptEvalCount: 200,
        },
      }),
    });
    expect(result.ok).toBe(true);
    const row = db.query(`SELECT summary, content FROM legos WHERE coord = ?`).get("A-1") as any;
    expect(row.summary).toBe("User and agent worked the daemon-test fix");
    // body is still the full verbatim render regardless of what the LLM wrote.
    expect(row.content).toContain("fix the daemon-test failure");
    expect(row.content).toContain("set up tasks for the fix");
  });

  it("rejects an empty headline and persists no row", async () => {
    const db = freshDb();
    const { atom, events } = claudeAtom();
    const result = await narrateAtomGrain(db, atom, events, {
      callOllamaOverride: async () => ({
        ok: true,
        result: { raw: '{"summary":"   "}', ms: 50, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 },
      }),
      maxRetries: 0,
    });
    expect(result.ok).toBe(false);
    const row = db.query(`SELECT * FROM legos WHERE coord = ?`).get("A-1");
    expect(row).toBeNull();
  });

  // LOCKED 2 — strip leading "#N " event markers from the PERSISTED body.
  it("LOCKED 2: strips leading #N event markers from the persisted body", async () => {
    const db = freshDb();
    const { atom, events } = claudeAtom();

    // The raw renderer DOES emit "#1 ... " / "#2 ... " markers.
    const rawRender = renderAtomItems(events, {});
    expect(rawRender).toMatch(/^#1 /);
    expect(rawRender).toContain("\n#2 ");

    const result = await narrateAtomGrain(db, atom, events, {
      callOllamaOverride: async () => ({
        ok: true,
        result: { raw: '{"summary":"headline","cite":"#1, #2"}', ms: 50, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 },
      }),
    });
    expect(result.ok).toBe(true);
    const row = db.query(`SELECT content FROM legos WHERE coord = ?`).get("A-1") as any;
    // No line of the persisted body begins with a "#N " event marker.
    for (const line of String(row.content).split("\n")) {
      expect(line).not.toMatch(/^#\d+ /);
    }
    // but the verbatim source text survives the strip.
    expect(row.content).toContain("fix the daemon-test failure");
    expect(row.content).toContain("set up tasks for the fix");
  });

  // LOCKED 1 — resolve "User" → ctx.user display name in the RENDERED body.
  it("LOCKED 1: resolves the literal \"User\" label to the journal-keeper's name in the body", async () => {
    const db = freshDb();
    const { atom, events } = claudeAtom();
    const user: UserIdentity = { primary: { email: "jordan@example.com", name: "Jordan Lee" }, aliases: [] };

    const result = await narrateAtomGrain(db, atom, events, {
      user,
      callOllamaOverride: async () => ({
        ok: true,
        result: { raw: '{"summary":"headline","cite":"#1"}', ms: 50, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 },
      }),
    });
    expect(result.ok).toBe(true);
    const row = db.query(`SELECT content FROM legos WHERE coord = ?`).get("A-1") as any;
    // "User said:" is now "Jordan Lee said:" — no bare literal "User" actor label remains.
    expect(row.content).toContain("Jordan Lee said:");
    expect(row.content).not.toContain("User said:");
  });

  it("LOCKED 1: renderAtomItems resolves \"User\" when ctx.user is provided", () => {
    const { events } = claudeAtom();
    const user: UserIdentity = { primary: { email: "jordan@example.com", name: "Jordan Lee" }, aliases: [] };
    const withUser = renderAtomItems(events, { user });
    expect(withUser).toContain("Jordan Lee said:");
    expect(withUser).not.toContain("User said:");
    // Without a user the literal "User" label is retained (back-compat).
    const noUser = renderAtomItems(events, {});
    expect(noUser).toContain("User said:");
  });

  it("KEEPS the no_events guard (permanent failure, no LLM call)", async () => {
    const db = freshDb();
    const { atom } = claudeAtom();
    const result = await narrateAtomGrain(db, atom, [], {
      callOllamaOverride: async () => { throw new Error("should not be called"); },
    });
    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe("no_events");
    expect(result.permanent).toBe(true);
  });

  it("KEEPS the oversize_payload guard (permanent failure, no LLM call)", async () => {
    const db = freshDb();
    const { atom } = claudeAtom();
    const big = "x".repeat(60_000);
    const events: Event[] = [
      { id: 1, ts: BASE_TS, source: "claude", type: "user_said", active: true, payload: { sessionId: "s1", text: big }, subjects: [] },
    ];
    const result = await narrateAtomGrain(db, { ...atom, event_ids: [1] }, events, {
      callOllamaOverride: async () => { throw new Error("should not be called"); },
    });
    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe("oversize_payload");
    expect(result.permanent).toBe(true);
  });
});
