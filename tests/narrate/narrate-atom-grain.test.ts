import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { narrateAtomGrain } from "../../src/narrate/narrate-atom-grain";
import type { Atom, Event } from "../../src/types";

const SCHEMA = readFileSync("src/db/schema.sql", "utf-8");
const BASE_TS = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000); // 2026-05-22

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  return db;
}

describe("narrateAtomGrain", () => {
  it("persists a closed atom as a grain='atom' lego with state='done' on success", async () => {
    const db = freshDb();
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
      { id: 1, ts: BASE_TS, source: "claude", type: "user_said", active: true, payload: { sessionId: "s1", text: "hi" }, subjects: [] },
      { id: 2, ts: BASE_TS + 60, source: "claude", type: "agent_said", active: false, payload: { sessionId: "s1", text: "hello" }, subjects: [] },
    ];
    const result = await narrateAtomGrain(db, atom, events, {
      callOllamaOverride: async () => ({
        ok: true,
        result: {
          raw: '{"summary":"#1, #2 Alice said hi and the assistant replied.","sentences":["#1 Alice said hi.","#2 The assistant replied with hello."]}',
          ms: 50, loadDurationMs: 0, evalCount: 100, promptEvalCount: 200,
        },
      }),
    });
    expect(result.ok).toBe(true);
    const row = db.query(`SELECT grain, state, summary FROM legos WHERE coord = ?`).get("A-1") as any;
    expect(row.grain).toBe("atom");
    expect(row.state).toBe("done");
    expect(row.summary).toContain("Alice");
  });

  it("does NOT persist on failure (leaves no row so replayDirtyOnly will retry)", async () => {
    const db = freshDb();
    const atom: Atom = {
      coord: "A-2",
      source: "claude",
      scope_key: "s1",
      start_ts: BASE_TS,
      end_ts: BASE_TS + 60,
      event_ids: [1],
      voice: "active",
      state: "closed",
    };
    const events: Event[] = [
      { id: 1, ts: BASE_TS, source: "claude", type: "user_said", active: true, payload: { sessionId: "s1", text: "hi" }, subjects: [] },
    ];
    const result = await narrateAtomGrain(db, atom, events, {
      callOllamaOverride: async () => ({ ok: true, result: { raw: "not json", ms: 50, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 } }),
      maxRetries: 0,
    });
    expect(result.ok).toBe(false);
    const row = db.query(`SELECT * FROM legos WHERE coord = ?`).get("A-2");
    expect(row).toBeNull();
  });
});
