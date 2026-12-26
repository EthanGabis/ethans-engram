// Tests for `engram note "<text>" [addr …]` — the LIGHTWEIGHT connecting note.
//
// Behavior under test (Phase 3.5 note-connects-memories):
//   1. note with 2 trailing addresses stores 2 edges (text-first parse).
//   2. note with NO addresses auto-links to the lego the agent last read
//      (getLastReadContext → source_coord as the single edge).
//   3. searchNotes finds a note by its text (FTS index populated on insert).
//   4. renderFind surfaces a note hit alongside legos + raw events.
//   5. the note path does NOT trigger re-narration (no lego flips done→dirty).
//
// The address-PARSING + edge-resolution + auto-link wiring lives inline in
// main()'s `note` branch in src/cli/index.ts, so the explicit-addresses path is
// exercised end-to-end via a CLI subprocess against a sandbox DB. The auto-link
// path depends on the per-shell session id, which doesn't cross the spawn
// boundary cleanly, so it's verified at the unit level against the exact helper
// (getLastReadContext) the branch calls.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import { openDb, insertEvent } from "../../src/db/index";
import { insertNote, searchNotes, notesAt, lcaOf } from "../../src/db/notes";
import { getLastReadContext } from "../../src/cli/workspace-derivers";
import { renderFind, renderFindOrHeat } from "../../src/cli/commands/find";
import { renderTreeView } from "../../src/render/tree-view";
import { setSimulatedTime, nowSeconds } from "../../src/clock";

const CLI = join(import.meta.dir, "..", "..", "src", "cli", "index.ts");

// Seed a minimal done-state lego row directly. updated_ts is NOT NULL.
function seedLego(
  db: Database,
  coord: string,
  grain: string,
  startTs: number,
  endTs: number,
  parent: string | null,
  summary: string,
  content: string,
): void {
  db.run(
    `INSERT OR IGNORE INTO legos
       (coord, grain, start_ts, end_ts, state, summary, content, parent_coord, updated_ts)
     VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
    [coord, grain, startTs, endTs, summary, content, parent, endTs],
  );
}

// Two day legos under one week, both with a child atom — gives the LCA logic a
// real tree to walk (LCA of two days = their week).
function seedTwoDayTree(db: Database): { dayA: string; dayB: string; week: string } {
  const T = 1_780_000_000;
  const week = "W-2026-05-25";
  const dayA = "D-2026-06-08";
  const dayB = "D-2026-06-09";
  seedLego(db, week, "week", T, T + 7 * 86400, null, "week summary", "week content");
  seedLego(db, dayA, "day", T, T + 86400, week, "day A summary", "day A content liquid");
  seedLego(db, dayB, "day", T + 86400, T + 2 * 86400, week, "day B summary", "day B content glass");
  return { dayA, dayB, week };
}

describe("engram note — explicit trailing addresses (CLI subprocess)", () => {
  let scratch: string;
  let dbPath: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "engram-note-connect-"));
    dbPath = join(scratch, "t.db");
    // Pre-create the tree the note will link.
    const db = openDb(dbPath);
    seedTwoDayTree(db);
    db.close();
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("stores 2 edges and homes the note at the LCA (text-first parse)", async () => {
    const proc = Bun.spawn(
      ["bun", CLI, "note", "ship the connecting-notes feature", "8.6.2026", "9.6.2026"],
      { env: { ...process.env, ENGRAM_DB: dbPath }, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;

    // Confirms the note was written + the two dates surfaced in the ✓ line.
    expect(out).toContain("✓ noted");
    expect(out).toContain("linked to");

    // Verify persistence: exactly one note with 2 edges, homed at the week (LCA).
    const db = openDb(dbPath);
    try {
      const homed = notesAt(db, "W-2026-05-25");
      expect(homed.length).toBe(1);
      expect(homed[0]!.edges.length).toBe(2);
      expect(homed[0]!.edges).toContain("D-2026-06-08");
      expect(homed[0]!.edges).toContain("D-2026-06-09");
      expect(homed[0]!.note_type).toBe("note");
      expect(homed[0]!.text).toBe("ship the connecting-notes feature");
    } finally {
      db.close();
    }
  });

  it("does NOT flip any lego done→dirty (notes are cross-links, not re-narration)", async () => {
    const proc = Bun.spawn(
      ["bun", CLI, "note", "no re-narration please", "8.6.2026", "9.6.2026"],
      { env: { ...process.env, ENGRAM_DB: dbPath }, stdout: "pipe", stderr: "pipe" },
    );
    await new Response(proc.stdout).text();
    await proc.exited;

    const db = openDb(dbPath);
    try {
      const dirty = db.query(`SELECT COUNT(*) AS n FROM legos WHERE state = 'dirty'`).get() as { n: number };
      expect(dirty.n).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("engram note — auto-link to last read (unit: the helper the branch calls)", () => {
  let db: Database;
  const T0 = 1_780_000_000;

  beforeEach(() => {
    db = openDb(":memory:");
    setSimulatedTime(T0 + 100);
    seedTwoDayTree(db);
  });

  afterEach(() => {
    db.close();
  });

  it("getLastReadContext resolves the just-read lego → that coord becomes the single edge", () => {
    const sid = "p_testshell";
    // Simulate the agent having just read day A. getLastReadContext resolves the
    // logged `cmd` via resolveToken, which accepts a raw `D-` coord directly —
    // that's the form an auto-classified lego_read carries (classifyKind matches
    // `D-`/`today`/etc., not a dotted date-coord).
    insertEvent(db, {
      ts: nowSeconds() - 5,
      source: "agent",
      type: "agent_read",
      payload: { cmd: "D-2026-06-08", session_id: sid, kind: "lego_read" },
      subjects: [],
    });

    const focus = getLastReadContext(db, sid);
    expect(focus.source_coord).toBe("D-2026-06-08");

    // The branch uses source_coord as the single edge when no addresses given.
    const edges = focus.source_coord ? [focus.source_coord] : [];
    expect(edges.length).toBe(1);
    const lca = edges.length ? lcaOf(db, edges) : null;
    insertNote(db, { ts: nowSeconds(), note_type: "note", text: "auto-linked insight", lca_coord: lca ?? "", edges, author: "agent" });

    const homed = notesAt(db, "D-2026-06-08");
    expect(homed.length).toBe(1);
    expect(homed[0]!.edges).toEqual(["D-2026-06-08"]);
  });

  it("writes an unanchored note (empty edges + empty home) when nothing was recently read", () => {
    const focus = getLastReadContext(db, "p_emptyshell");
    expect(focus.source_coord).toBeNull();
    // Mirror the branch's unanchored path.
    insertNote(db, { ts: nowSeconds(), note_type: "note", text: "floating thought", lca_coord: "", edges: [], author: "agent" });
    // It exists (homed at ""), findable, but linked to nothing.
    const hits = searchNotes(db, "floating");
    expect(hits.length).toBe(1);
    expect(hits[0]!.edges.length).toBe(0);
  });
});

describe("searchNotes — FTS over note bodies", () => {
  let db: Database;

  beforeEach(() => {
    db = openDb(":memory:");
    setSimulatedTime(1_780_000_500);
  });

  afterEach(() => {
    db.close();
  });

  it("returns [] (no throw) before any note is written (side-effect-free)", () => {
    let hits: ReturnType<typeof searchNotes> = [];
    expect(() => { hits = searchNotes(db, "anything"); }).not.toThrow();
    expect(hits.length).toBe(0);
    // The read must NOT have created the notes table.
    const exists = db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name='notes'`).get();
    expect(exists).toBeNull();
  });

  it("finds a note by a word in its text", () => {
    insertNote(db, { ts: 1_780_000_400, note_type: "note", text: "the orchestrator drain is serial on purpose", lca_coord: "D-2026-06-08", edges: ["D-2026-06-08"], author: "agent" });
    const hits = searchNotes(db, "orchestrator");
    expect(hits.length).toBe(1);
    expect(hits[0]!.text).toContain("orchestrator");
    expect(hits[0]!.edges).toEqual(["D-2026-06-08"]);
  });

  it("does not throw on a hyphenated query and matches a hyphenated token", () => {
    insertNote(db, { ts: 1_780_000_400, note_type: "note", text: "self-learn pushNames into the directory", lca_coord: "", edges: [], author: "agent" });
    let hits: ReturnType<typeof searchNotes> = [];
    expect(() => { hits = searchNotes(db, "self-learn"); }).not.toThrow();
    expect(hits.length).toBe(1);
  });

  it("returns notes recency-first (ts DESC)", () => {
    insertNote(db, { ts: 1_780_000_100, note_type: "note", text: "shared keyword early", lca_coord: "", edges: [], author: "agent" });
    insertNote(db, { ts: 1_780_000_900, note_type: "note", text: "shared keyword late", lca_coord: "", edges: [], author: "agent" });
    insertNote(db, { ts: 1_780_000_500, note_type: "note", text: "shared keyword mid", lca_coord: "", edges: [], author: "agent" });
    const hits = searchNotes(db, "keyword");
    expect(hits.length).toBe(3);
    expect(hits[0]!.ts).toBe(1_780_000_900);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.ts).toBeGreaterThanOrEqual(hits[i]!.ts);
    }
  });
});

describe("renderFind — surfaces notes alongside legos + raw events", () => {
  let db: Database;
  const T0 = 1_780_000_000;

  beforeEach(() => {
    db = openDb(":memory:");
    setSimulatedTime(T0 + 86400);
    seedTwoDayTree(db);
  });

  afterEach(() => {
    db.close();
  });

  it("renders a 📝 note hit when a note matches the query", () => {
    insertNote(db, {
      ts: T0 + 50,
      note_type: "note",
      text: "watermelon sugar architecture decision",
      lca_coord: "D-2026-06-08",
      edges: ["D-2026-06-08"],
      author: "agent",
    });
    const out = renderFind(db, "watermelon");
    expect(out).not.toMatch(/no matches/i);
    expect(out).toContain("📝 note");
    expect(out).toContain("watermelon");
    // The edge resolves to a human date-coord (8.6.2026).
    expect(out).toContain("linked to");
    expect(out).toContain("8.6.2026");
  });

  it("merges a note hit with a raw-event hit in one result set", () => {
    insertNote(db, { ts: T0 + 7200, note_type: "note", text: "engage the design system note", lca_coord: "", edges: [], author: "agent" });
    insertEvent(db, { ts: T0 + 100, source: "claude", type: "user_said", payload: { text: "engage the design system in code" }, subjects: [] });
    const out = renderFind(db, "engage");
    expect(out).not.toMatch(/no matches/i);
    expect(out).toContain("📝 note");
    expect(out).toContain("claude:user_said");
  });

  it("multi-word query with a hyphenated token does not silently miss", () => {
    // Regression: liberalizeQuery's injected OR made sanitizeFtsQuery skip
    // quoting, so the bare hyphen token reached FTS5 raw ("no such column"),
    // every searcher swallowed the error, and find reported "no matches".
    insertNote(db, { ts: T0 + 50, note_type: "note", text: "the three-move surface is live", lca_coord: "", edges: ["D-2026-06-08"], author: "agent" });
    const out = renderFind(db, "three-move surface");
    expect(out).not.toMatch(/no matches/i);
    expect(out).toContain("📝 note");
  });
});

describe("notesAt — a connecting note surfaces at EVERY linked node", () => {
  let db: Database;

  beforeEach(() => {
    db = openDb(":memory:");
    setSimulatedTime(1_780_000_500);
  });

  afterEach(() => {
    db.close();
  });

  it("matches by edge even when lca_coord is empty (two day edges share no parent chain)", () => {
    insertNote(db, { ts: 1_780_000_400, note_type: "note", text: "links two days", lca_coord: "", edges: ["D-2026-06-08", "D-2026-06-09"], author: "agent" });
    expect(notesAt(db, "D-2026-06-08").length).toBe(1);
    expect(notesAt(db, "D-2026-06-09").length).toBe(1);
    expect(notesAt(db, "D-2026-06-07").length).toBe(0);
  });

  it("still matches a note homed at the coord (lca_coord) without duplication", () => {
    insertNote(db, { ts: 1_780_000_400, note_type: "note", text: "homed and edged at the same day", lca_coord: "D-2026-06-08", edges: ["D-2026-06-08"], author: "agent" });
    expect(notesAt(db, "D-2026-06-08").length).toBe(1);
  });
});

describe("engram note — a note is visible again", () => {
  let scratch: string;
  let db: Database;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "engram-note-visible-"));
    db = openDb(join(scratch, "t.db"));
    const T = Date.UTC(2026, 5, 8, 9) / 1000;
    setSimulatedTime(T + 86400);
    seedLego(db, "D-2026-06-08", "day", T, T + 3600, null, "day summary", "");
    seedLego(db, "A-2026-06-08T09:00:00", "atom", T, T + 60, "D-2026-06-08", "a commit", "commit text");
    insertNote(db, { ts: T, text: "retry webhooks three times", lca_coord: "A-2026-06-08T09:00:00", edges: ["A-2026-06-08T09:00:00"] });
  });
  afterEach(() => {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it("on a read of the single moment that it links to", () => {
    const out = renderTreeView(db, "8.6.2026.1");
    expect(out).toContain("commit text");
    expect(out).toContain("retry webhooks three times");
  });

  it("in the results of the heatmap search, but not in a filtered search", async () => {
    const deps = { indexed: () => true, reachable: async () => true, heat: async () => "HEATMAP" };
    const out = await renderFindOrHeat(db, "webhooks", undefined, deps);
    expect(out).toStartWith("HEATMAP");
    expect(out).toContain("retry webhooks three times");
    expect(await renderFindOrHeat(db, "webhooks", undefined, deps, undefined, { grain: "day" })).toBe("HEATMAP");
  });
});
