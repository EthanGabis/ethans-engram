import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { setSimulatedTime } from "../../src/clock";
import { handleFind, liberalizeQuery } from "../../src/cli/commands/find";
import { openDb } from "../../src/db";

function openTestDb(): Database {
  // openDb runs migrations (e.g., ALTER TABLE raw_events ADD COLUMN active),
  // which the bare schema.sql doesn't include.
  return openDb(":memory:");
}

function seedRawEvent(
  db: Database,
  id: number,
  source: string,
  type: string,
  ts: number,
  payload: object,
  natural_id: string,
): void {
  db.run(
    `INSERT INTO raw_events (id, source, type, ts, payload, natural_id, active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [id, source, type, ts, JSON.stringify(payload), natural_id],
  );
}

describe("handleFind (raw scope)", () => {
  let db: Database;
  const T0 = 1_700_000_000;

  beforeEach(() => {
    db = openTestDb();
    setSimulatedTime(T0 + 86400 * 7);
    seedRawEvent(db, 100, "gmail", "email_received", T0, {
      sender: "alice@example.com",
      to: ["paul.marlowe@example.com"],
      subject: "Raptor hedge structure question",
      snippet: "Paul — quick question about the raptor hedge structure on the LJM2 side. The notional we're considering is $50M.",
    }, "msg-100");
    seedRawEvent(db, 200, "gmail", "email_sent", T0 + 3600, {
      sender: "paul.marlowe@example.com",
      to: ["alice@example.com"],
      subject: "Re: Raptor hedge",
      snippet: "Alice — the raptor structure works for that notional. Loop in Mike for sign-off.",
    }, "msg-200");
    seedRawEvent(db, 300, "gmail", "email_received", T0 + 7200, {
      sender: "bob@example.com",
      to: ["paul.marlowe@example.com"],
      subject: "Lunch?",
      snippet: "Want to grab lunch tomorrow?",
    }, "msg-300");
  });

  it("returns top-N hits with full payload inline", () => {
    const r = handleFind(db, { query: "raptor", top: 2, scope: "raw" });
    expect(r.data.ok).toBe(true);
    expect(r.data.scope).toBe("raw");
    expect(r.data.total_hits).toBe(2);
    expect(r.data.hits.length).toBe(2);

    for (const hit of r.data.hits as any[]) {
      expect(hit.short_id).toMatch(/^e[0-9a-z]+$/);
      expect(hit.payload).toBeDefined();
      expect(typeof hit.payload).toBe("object");
      expect((hit.payload as any).snippet).toBeTruthy();
      expect(typeof (hit.payload as any).snippet).toBe("string");
      expect(((hit.payload as any).snippet as string).length).toBeGreaterThan(0);
      expect(hit.kind).toMatch(/^gmail:email_/);
      expect(hit.ts).toBeGreaterThan(0);
    }
  });

  it("returns empty hits array (not error) when query has 0 matches", () => {
    const r = handleFind(db, { query: "notarealword12345", top: 5, scope: "raw" });
    expect(r.data.ok).toBe(true);
    expect(r.data.total_hits).toBe(0);
    expect(r.data.hits).toEqual([]);
  });

  it("respects --source filter", () => {
    seedRawEvent(db, 400, "git", "commit_pushed", T0 + 9000, {
      message: "fix: raptor hedge edge case",
    }, "git-400");
    const all = handleFind(db, { query: "raptor", top: 10, scope: "raw" });
    const onlyGmail = handleFind(db, { query: "raptor", top: 10, scope: "raw", source: "gmail" });
    expect(all.data.total_hits).toBeGreaterThan(onlyGmail.data.total_hits);
    for (const h of onlyGmail.data.hits as any[]) {
      expect(h.kind.startsWith("gmail:")).toBe(true);
    }
  });

  it("respects --since cutoff", () => {
    const r = handleFind(db, {
      query: "raptor",
      top: 10,
      scope: "raw",
      since: T0 + 1800, // drops the first event
    });
    for (const h of r.data.hits as any[]) {
      expect(h.ts).toBeGreaterThanOrEqual(T0 + 1800);
    }
  });

  it("default top is 5, default scope is raw", () => {
    const r = handleFind(db, { query: "raptor" });
    expect(r.data.scope).toBe("raw");
    expect(r.meta.top).toBe(5);
  });

  it("multi-word query is liberalized to OR-form so it actually matches", () => {
    const r = handleFind(db, { query: "raptor hedge", top: 5, scope: "raw" });
    expect(r.data.ok).toBe(true);
    expect(r.data.total_hits).toBeGreaterThan(0);
    expect(r.data.query).toBe('"raptor" OR "hedge"');
    expect(r.meta.query).toBe('"raptor" OR "hedge"');
  });
});

describe("liberalizeQuery", () => {
  it("passes single token through", () => {
    expect(liberalizeQuery("raptor")).toBe("raptor");
  });

  it("auto-ORs multi-word queries with no operator", () => {
    expect(liberalizeQuery("raptor hedge")).toBe('"raptor" OR "hedge"');
    expect(liberalizeQuery("  ljm  raptor  ")).toBe('"ljm" OR "raptor"');
  });

  it("leaves explicit AND/OR/NOT/NEAR alone", () => {
    expect(liberalizeQuery("raptor AND hedge")).toBe("raptor AND hedge");
    expect(liberalizeQuery("raptor OR hedge")).toBe("raptor OR hedge");
    expect(liberalizeQuery("raptor NOT hedge")).toBe("raptor NOT hedge");
    expect(liberalizeQuery("raptor NEAR hedge")).toBe("raptor NEAR hedge");
  });

  it("leaves quoted phrases alone", () => {
    expect(liberalizeQuery('"raptor hedge"')).toBe('"raptor hedge"');
  });

  it("leaves prefix wildcard queries alone", () => {
    expect(liberalizeQuery("rapt*")).toBe("rapt*");
    expect(liberalizeQuery("raptor hedg*")).toBe("raptor hedg*");
  });

  it("returns empty string unchanged", () => {
    expect(liberalizeQuery("")).toBe("");
    expect(liberalizeQuery("   ")).toBe("");
  });
});
