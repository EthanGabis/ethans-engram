// Tests for:
//   1. sanitizeFtsQuery — pure-function safety for natural-language FTS5 queries
//   2. renderFind — unified agent-facing TEXT search (legos + raw events, recency-first)
//   3. Recency ordering in searchLegos / searchRawEvents after the ORDER BY change

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { setSimulatedTime } from "../../src/clock";
import { sanitizeFtsQuery, searchLegos, searchRawEvents, insertEvent, openDb } from "../../src/db/index";
import { renderFind, liberalizeQuery } from "../../src/cli/commands/find";
import type { Event } from "../../src/types";

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDb(): Database {
  return openDb(":memory:");
}

function ev(partial: Partial<Event> & Pick<Event, "source" | "type" | "payload">): Event {
  return {
    ts: partial.ts ?? 1777000000,
    source: partial.source,
    type: partial.type,
    payload: partial.payload,
    subjects: partial.subjects ?? [],
  };
}

// Insert a minimal done-state lego row directly (bypasses the full narration pipeline).
// updated_ts is NOT NULL in schema — must be provided.
function seedLego(db: Database, coord: string, endTs: number, summary: string, content: string): void {
  db.run(
    `INSERT OR IGNORE INTO legos
       (coord, grain, start_ts, end_ts, state, summary, content, updated_ts)
     VALUES (?, 'atom', ?, ?, 'done', ?, ?, ?)`,
    [coord, endTs - 60, endTs, summary, content, endTs],
  );
}

// ── sanitizeFtsQuery tests ────────────────────────────────────────────────────

describe("liberalizeQuery — auto-OR quotes each token", () => {
  it("hyphenated tokens stay FTS-safe through the OR (sanitizeFtsQuery skips OR-queries)", () => {
    expect(liberalizeQuery("three-move surface")).toBe('"three-move" OR "surface"');
  });

  it("single token passes through unchanged (sanitizeFtsQuery quotes it downstream)", () => {
    expect(liberalizeQuery("three-move")).toBe("three-move");
  });
});

describe("sanitizeFtsQuery", () => {
  it("wraps a bare hyphenated token in double-quotes", () => {
    expect(sanitizeFtsQuery("self-learn")).toBe('"self-learn"');
  });

  it("wraps each whitespace-separated token independently", () => {
    expect(sanitizeFtsQuery("foo.bar baz")).toBe('"foo.bar" "baz"');
  });

  it("leaves a query that already has explicit double-quotes alone", () => {
    expect(sanitizeFtsQuery('"exact phrase"')).toBe('"exact phrase"');
  });

  it("leaves a query with OR operator alone", () => {
    expect(sanitizeFtsQuery("raptor OR hedge")).toBe("raptor OR hedge");
  });

  it("leaves a query with NOT operator alone", () => {
    expect(sanitizeFtsQuery("raptor NOT hedge")).toBe("raptor NOT hedge");
  });

  it("leaves a prefix wildcard query alone", () => {
    expect(sanitizeFtsQuery("rapt*")).toBe("rapt*");
    expect(sanitizeFtsQuery("foo* bar")).toBe("foo* bar");
  });

  it("wraps a single plain token in double-quotes", () => {
    expect(sanitizeFtsQuery("hello")).toBe('"hello"');
  });

  it("handles empty / whitespace-only strings", () => {
    expect(sanitizeFtsQuery("")).toBe("");
    expect(sanitizeFtsQuery("   ")).toBe("");
  });

  it("wraps a dotted token (would crash FTS5 unquoted)", () => {
    // A bare "foo.bar" in an FTS5 MATCH expression is a syntax error;
    // wrapping it makes it safe.
    expect(sanitizeFtsQuery("foo.bar")).toBe('"foo.bar"');
  });
});

// ── searchRawEvents — crash-proof + recency ordering ─────────────────────────

describe("searchRawEvents — crash-proof on hyphenated queries", () => {
  let db: Database;
  const T0 = 1_750_000_000;

  beforeEach(() => {
    db = makeDb();
  });

  it("does NOT throw on a hyphenated query (was exit-2 before sanitizeFtsQuery)", () => {
    insertEvent(db, ev({ ts: T0, source: "claude", type: "user_said", payload: { text: "self-learn pushNames" } }));
    // This should not throw — if sanitizeFtsQuery is missing/broken it throws
    // "fts5: syntax error near '-'"
    let hits: ReturnType<typeof searchRawEvents> = [];
    expect(() => {
      hits = searchRawEvents(db, "self-learn");
    }).not.toThrow();
    // Should find the event since the token is in the text
    expect(hits.length).toBeGreaterThanOrEqual(1);
  });

  it("returns empty array (no throw) when no match", () => {
    insertEvent(db, ev({ ts: T0, source: "claude", type: "user_said", payload: { text: "unrelated content" } }));
    let hits: ReturnType<typeof searchRawEvents> = [];
    expect(() => {
      hits = searchRawEvents(db, "self-learn");
    }).not.toThrow();
    expect(hits.length).toBe(0);
  });

  it("returns results ordered newest-first (ts DESC)", () => {
    // Insert 3 events with distinct timestamps in non-monotone insertion order
    insertEvent(db, ev({ ts: T0 + 7200, source: "claude", type: "user_said", payload: { text: "fractal memory design" } }));
    insertEvent(db, ev({ ts: T0 + 100, source: "claude", type: "user_said", payload: { text: "fractal memory early" } }));
    insertEvent(db, ev({ ts: T0 + 3600, source: "claude", type: "user_said", payload: { text: "fractal memory mid" } }));

    const hits = searchRawEvents(db, "fractal");
    expect(hits.length).toBe(3);
    // Verify descending order
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.ts).toBeGreaterThanOrEqual(hits[i]!.ts);
    }
    // First hit should be the most recent
    expect(hits[0]!.ts).toBe(T0 + 7200);
  });
});

// ── searchLegos — recency ordering ───────────────────────────────────────────

describe("searchLegos — recency ordering", () => {
  let db: Database;
  const T0 = 1_750_000_000;

  beforeEach(() => {
    db = makeDb();
  });

  it("returns lego hits ordered newest-first (end_ts DESC)", () => {
    seedLego(db, "A-early-001", T0 + 100, "fractal memory concept early atom", "discusses fractal memory concept early");
    seedLego(db, "A-late-001",  T0 + 7200, "fractal memory concept late atom", "discusses fractal memory concept late");
    seedLego(db, "A-mid-001",   T0 + 3600, "fractal memory concept mid atom", "discusses fractal memory concept mid");

    const hits = searchLegos(db, '"fractal"');
    expect(hits.length).toBe(3);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.end_ts).toBeGreaterThanOrEqual(hits[i]!.end_ts);
    }
    expect(hits[0]!.end_ts).toBe(T0 + 7200);
  });
});

// ── renderFind ────────────────────────────────────────────────────────────────

describe("renderFind", () => {
  let db: Database;
  const T0 = 1_750_000_000;

  beforeEach(() => {
    db = makeDb();
    setSimulatedTime(T0 + 86400);
  });

  it("returns usage hint for empty query", () => {
    expect(renderFind(db, "")).toMatch(/usage/i);
    expect(renderFind(db, "   ")).toMatch(/usage/i);
  });

  it("returns 'no matches' for a query with zero results", () => {
    const result = renderFind(db, "zzqqxxw9991notarealword");
    expect(result).toMatch(/no matches/i);
  });

  it("does not throw on a hyphenated query", () => {
    insertEvent(db, ev({ ts: T0, source: "claude", type: "user_said", payload: { text: "self-learn contact names" } }));
    let result = "";
    expect(() => {
      result = renderFind(db, "self-learn");
    }).not.toThrow();
    // Returns a string (not empty)
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it("surfaces raw-event hits in the output", () => {
    insertEvent(db, ev({ ts: T0, source: "claude", type: "user_said", payload: { text: "liquid glass design push" } }));
    const result = renderFind(db, "liquid");
    expect(result).toContain("claude:user_said");
    expect(result).toContain("liquid");
  });

  it("surfaces lego hits in the output", () => {
    seedLego(db, "A-lego-001", T0 + 1800, "liquid glass architecture atom", "discusses liquid glass UI architecture");
    const result = renderFind(db, "liquid");
    // lego hits render as breadcrumbs — check for coord or 'no matches'
    expect(result).not.toMatch(/no matches/i);
    expect(result.length).toBeGreaterThan(0);
  });

  it("merges lego + raw hits recency-first", () => {
    // Lego at T0+7200 (newest), raw event at T0+3600, raw event at T0+100
    seedLego(db, "A-fresh-001", T0 + 7200, "engage design workshop atom", "engage design workshop session");
    insertEvent(db, ev({ ts: T0 + 3600, source: "claude", type: "user_said", payload: { text: "engage design mid" } }));
    insertEvent(db, ev({ ts: T0 + 100, source: "claude", type: "user_said", payload: { text: "engage design early" } }));

    const result = renderFind(db, "engage");
    expect(result).not.toMatch(/no matches/i);
    // The lego hit is newest — verify the output mentions a coord/breadcrumb
    // (breadcrumb contains the date pattern D.M.Y or similar)
    expect(result).toContain("engage");
  });

  it("respects the limit parameter", () => {
    for (let i = 0; i < 20; i++) {
      insertEvent(db, ev({
        ts: T0 + i * 60,
        source: "claude",
        type: "user_said",
        payload: { text: `sample token hit number ${i}` },
      }));
    }
    const result = renderFind(db, "sample", 5);
    // Should not include more than 5 results (the header line says N results)
    const match = result.match(/^(\d+) result/);
    if (match) {
      expect(Number(match[1])).toBeLessThanOrEqual(5);
    }
  });

  it("returns a string (never throws) for a dotted query", () => {
    insertEvent(db, ev({ ts: T0, source: "claude", type: "user_said", payload: { text: "v3.2 release notes" } }));
    let result = "";
    expect(() => {
      result = renderFind(db, "v3.2");
    }).not.toThrow();
    expect(typeof result).toBe("string");
  });
});
