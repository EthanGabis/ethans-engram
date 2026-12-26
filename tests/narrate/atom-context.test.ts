import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/db/index";
import { lookupAdjacentAtoms, renderContext } from "../../src/narrate/atom-context";
import type { PriorAtomSummary } from "../../src/narrate/atom-context";
import type { Atom } from "../../src/types";

const BASE_TS = 1745000000;

// ---------------------------------------------------------------------------
// Helper: insert a blocks row directly
// ---------------------------------------------------------------------------
function insertBlock(
  db: Database,
  row: {
    coord: string;
    grain?: string;
    source?: string | null;
    scope_key?: string | null;
    start_ts: number;
    end_ts: number;
    state?: string;
    voice?: string;
    event_ids?: string;
    summary?: string;
    sentences_json?: string;
    updated_ts?: number;
  },
): void {
  db.query(`
    INSERT INTO blocks
      (coord, grain, source, scope_key, start_ts, end_ts, state, voice, event_ids, summary, sentences_json, updated_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.coord,
    row.grain ?? "atom",
    row.source ?? null,
    row.scope_key ?? null,
    row.start_ts,
    row.end_ts,
    row.state ?? "closed",
    row.voice ?? "active",
    row.event_ids ?? "[]",
    row.summary ?? "",
    row.sentences_json ?? "[]",
    row.updated_ts ?? row.end_ts,
  );
}

// ---------------------------------------------------------------------------
// lookupAdjacentAtoms
// ---------------------------------------------------------------------------

describe("lookupAdjacentAtoms", () => {
  it("1. atomic source (git, scope_key=null) → []", () => {
    const db = openDb(":memory:");
    const atom: Atom = {
      coord: "A-100",
      source: "git",
      scope_key: null,
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [1],
      voice: "active",
      state: "closed",
    };
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("2. gap source with no priors in window → []", () => {
    const db = openDb(":memory:");
    const atom: Atom = {
      coord: "A-101",
      source: "claude",
      scope_key: "sess-empty",
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [1],
      voice: "active",
      state: "closed",
    };
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("3. claude — 1 prior 30 min earlier (same sessionId) → 1 returned", () => {
    const db = openDb(":memory:");
    const sessionId = "sess-30min";
    const atom: Atom = {
      coord: "A-200",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS + 1800, // atom starts 30min after BASE_TS
      end_ts: BASE_TS + 3600,
      event_ids: [2],
      voice: "active",
      state: "closed",
    };
    // Prior ends 1700s before atom.start_ts — well within the 1h lookback
    insertBlock(db, {
      coord: "A-199",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS,           // 30 min before atom.start_ts
      end_ts: BASE_TS + 100,       // ends before atom.start_ts ✓
      state: "closed",
      summary: "Prior work",
    });
    const priors = lookupAdjacentAtoms(db, atom);
    expect(priors).toHaveLength(1);
    expect(priors[0]!.coord).toBe("A-199");
    expect(priors[0]!.summary).toBe("Prior work");
  });

  it("4. claude — 1 prior 2 hours earlier → [] (outside 1h lookback)", () => {
    const db = openDb(":memory:");
    const sessionId = "sess-2h";
    const atom: Atom = {
      coord: "A-300",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [3],
      voice: "active",
      state: "closed",
    };
    // fromTs = BASE_TS + 1800 - 3600 = BASE_TS - 1800
    // Prior starts at BASE_TS - 5400, which is < fromTs → excluded
    insertBlock(db, {
      coord: "A-299",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS - 5400,    // 2h before atom.start_ts
      end_ts: BASE_TS - 5300,
      state: "closed",
      summary: "Too old",
    });
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("5. gmail — 4 priors in the window → max 3 returned (most recent 3)", () => {
    const db = openDb(":memory:");
    const chatId = "thread-4";
    const atom: Atom = {
      coord: "A-500",
      source: "gmail",
      scope_key: chatId,
      start_ts: BASE_TS + 7200,   // atom is 2h after BASE_TS
      end_ts: BASE_TS + 8000,
      event_ids: [4],
      voice: "active",
      state: "closed",
    };
    // All 4 priors have start_ts > BASE_TS — all within window
    for (let i = 1; i <= 4; i++) {
      insertBlock(db, {
        coord: `A-5${i}`,
        source: "gmail",
        scope_key: chatId,
        start_ts: BASE_TS + i * 100,
        end_ts: BASE_TS + i * 100 + 50,
        state: "closed",
        summary: `Prior ${i}`,
      });
    }
    const priors = lookupAdjacentAtoms(db, atom);
    expect(priors).toHaveLength(3);
    // ORDER BY DESC LIMIT 3 picks the 3 most recent (i=4, 3, 2), then reversed → 2, 3, 4
    expect(priors[0]!.coord).toBe("A-52");
    expect(priors[1]!.coord).toBe("A-53");
    expect(priors[2]!.coord).toBe("A-54");
    // The least recent (A-51 at BASE_TS+100) must be absent
    expect(priors.find((p) => p.coord === "A-51")).toBeUndefined();
  });

  it("6. different scope_key → not returned", () => {
    const db = openDb(":memory:");
    const atom: Atom = {
      coord: "A-600",
      source: "claude",
      scope_key: "sess-A",
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [5],
      voice: "active",
      state: "closed",
    };
    insertBlock(db, {
      coord: "A-599",
      source: "claude",
      scope_key: "sess-B",   // different scope_key
      start_ts: BASE_TS,
      end_ts: BASE_TS + 100,
      state: "closed",
      summary: "Different session",
    });
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("7. different source (claude vs gmail) → not returned", () => {
    const db = openDb(":memory:");
    const atom: Atom = {
      coord: "A-700",
      source: "gmail",
      scope_key: "thread-1",
      start_ts: BASE_TS + 86400,  // 24h into BASE_TS (within gmail's 24h lookback)
      end_ts: BASE_TS + 90000,
      event_ids: [6],
      voice: "passive",
      state: "closed",
    };
    insertBlock(db, {
      coord: "A-699",
      source: "claude",   // wrong source
      scope_key: "thread-1",
      start_ts: BASE_TS,
      end_ts: BASE_TS + 100,
      state: "closed",
      summary: "Wrong source",
    });
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("8. prior in state='open' → not returned", () => {
    const db = openDb(":memory:");
    const sessionId = "sess-open";
    const atom: Atom = {
      coord: "A-800",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [7],
      voice: "active",
      state: "closed",
    };
    insertBlock(db, {
      coord: "A-799",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS,
      end_ts: BASE_TS + 100,
      state: "open",         // excluded: only 'closed' and 'needs_review' pass
      summary: "Open atom",
    });
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("9. prior in state='dirty' → not returned", () => {
    const db = openDb(":memory:");
    const sessionId = "sess-dirty";
    const atom: Atom = {
      coord: "A-900",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS + 1800,
      end_ts: BASE_TS + 3600,
      event_ids: [8],
      voice: "active",
      state: "closed",
    };
    insertBlock(db, {
      coord: "A-899",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS,
      end_ts: BASE_TS + 100,
      state: "dirty",        // excluded
      summary: "Dirty atom",
    });
    expect(lookupAdjacentAtoms(db, atom)).toEqual([]);
  });

  it("10. priors returned in chronological order (oldest first)", () => {
    const db = openDb(":memory:");
    const sessionId = "sess-order";
    const atom: Atom = {
      coord: "A-1000",
      source: "claude",
      scope_key: sessionId,
      start_ts: BASE_TS + 3600,
      end_ts: BASE_TS + 4000,
      event_ids: [9],
      voice: "active",
      state: "closed",
    };
    // Insert in non-chronological order to prove sorting is by DB query, not insert order
    insertBlock(db, { coord: "A-1003", source: "claude", scope_key: sessionId, start_ts: BASE_TS + 300, end_ts: BASE_TS + 350, state: "closed", summary: "Third" });
    insertBlock(db, { coord: "A-1001", source: "claude", scope_key: sessionId, start_ts: BASE_TS + 100, end_ts: BASE_TS + 150, state: "closed", summary: "First" });
    insertBlock(db, { coord: "A-1002", source: "claude", scope_key: sessionId, start_ts: BASE_TS + 200, end_ts: BASE_TS + 250, state: "closed", summary: "Second" });

    const priors = lookupAdjacentAtoms(db, atom);
    expect(priors).toHaveLength(3);
    expect(priors[0]!.start_ts).toBe(BASE_TS + 100);
    expect(priors[1]!.start_ts).toBe(BASE_TS + 200);
    expect(priors[2]!.start_ts).toBe(BASE_TS + 300);
    expect(priors[0]!.summary).toBe("First");
    expect(priors[1]!.summary).toBe("Second");
    expect(priors[2]!.summary).toBe("Third");
  });
});

// ---------------------------------------------------------------------------
// renderContext
// ---------------------------------------------------------------------------

describe("renderContext", () => {
  it("11. renderContext([]) → empty string", () => {
    expect(renderContext([])).toBe("");
  });

  it("12. renderContext(priors) → each row matches · HH:MM · <coord> · <summary>", () => {
    const priors: PriorAtomSummary[] = [
      { coord: "A-1", start_ts: BASE_TS,      summary: "First summary"  },
      { coord: "A-2", start_ts: BASE_TS + 60, summary: "Second summary" },
    ];
    const rendered = renderContext(priors);
    const lines = rendered.split("\n");
    expect(lines).toHaveLength(2);
    // Each line: · HH:MM · coord · summary
    expect(lines[0]).toMatch(/^· \d{2}:\d{2} · A-1 · First summary$/);
    expect(lines[1]).toMatch(/^· \d{2}:\d{2} · A-2 · Second summary$/);
  });

  it("13. summary longer than 200 chars truncated to 197 chars + '...'", () => {
    const longSummary = "a".repeat(210);
    const priors: PriorAtomSummary[] = [
      { coord: "A-1", start_ts: BASE_TS, summary: longSummary },
    ];
    const rendered = renderContext(priors);
    const line = rendered.split("\n")[0]!;
    // The summary portion must be exactly 200 chars: 197 'a's + "..."
    const expectedSuffix = "a".repeat(197) + "...";
    expect(line.endsWith(expectedSuffix)).toBe(true);
    // The original 210-char summary must not appear verbatim
    expect(line).not.toContain("a".repeat(210));
  });
});
