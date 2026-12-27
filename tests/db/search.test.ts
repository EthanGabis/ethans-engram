import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, insertEvent, searchRawEvents } from "../../src/db/index";
import type { Event } from "../../src/types";

function makeDb() {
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

describe("searchRawEvents", () => {
  it("finds claude user_said text via FTS", () => {
    const db = makeDb();
    insertEvent(
      db,
      ev({ source: "claude", type: "user_said", payload: { text: "liquid glass design is the future" } }),
    );
    insertEvent(
      db,
      ev({
        source: "gmail",
        type: "email_received",
        payload: { subject: "Production alert", snippet: "the deploy broke" },
      }),
    );
    insertEvent(db, ev({ source: "claude", type: "page_visited", payload: { url: "/home" } }));

    const hits = searchRawEvents(db, "liquid glass");
    expect(hits.length).toBe(1);
    expect(hits[0]!.source).toBe("claude");
    expect(hits[0]!.type).toBe("user_said");
    expect(hits[0]!.snippet).toContain("liquid");
  });

  it("finds gmail email by subject/snippet", () => {
    const db = makeDb();
    insertEvent(
      db,
      ev({ source: "claude", type: "user_said", payload: { text: "liquid glass design is the future" } }),
    );
    insertEvent(
      db,
      ev({
        source: "gmail",
        type: "email_received",
        payload: { subject: "Production alert", snippet: "the deploy broke" },
      }),
    );

    const hits = searchRawEvents(db, "production");
    expect(hits.length).toBe(1);
    expect(hits[0]!.source).toBe("gmail");
  });

  it("does not index page_visited events", () => {
    const db = makeDb();
    insertEvent(db, ev({ source: "claude", type: "page_visited", payload: { url: "/home" } }));
    const hits = searchRawEvents(db, "home");
    expect(hits.length).toBe(0);
  });

  it("returns empty on missing terms", () => {
    const db = makeDb();
    insertEvent(
      db,
      ev({ source: "claude", type: "user_said", payload: { text: "liquid glass design is the future" } }),
    );
    const hits = searchRawEvents(db, "missing term nobody");
    expect(hits.length).toBe(0);
  });

  const SOURCES: [source: string, type: string, payload: Record<string, unknown>][] = [
    ["openclaw", "user_said", { text: "zebra" }],
    ["codex", "agent_said", { text: "zebra" }],
    ["calendar", "event_scheduled", { title: "zebra review", location: "Room 4" }],
    ["calendar", "event_scheduled", { title: "Review", location: "zebra room" }],
    ["sms", "sms_received", { body: "zebra" }],
    ["note", "note_saved", { title: "zebra", text: "x" }],
  ];

  it.each(SOURCES)("indexes a new %s event at once: %s %o", (source, type, payload) => {
    const db = makeDb();
    insertEvent(db, ev({ source, type, payload } as any));
    expect(searchRawEvents(db, "zebra").map((h) => h.source)).toEqual([source]);
  });

  it("indexes the events of a database that has an older trigger, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-fts-old-"));
    const path = join(dir, "t.db");
    try {
      const old = openDb(path);
      old.run("DROP TRIGGER raw_events_fts_insert");
      old.run(`CREATE TRIGGER raw_events_fts_insert AFTER INSERT ON raw_events WHEN new.source = 'claude'
               BEGIN INSERT INTO raw_events_fts (id, source, type, ts, text)
                 VALUES (new.id, new.source, new.type, new.ts, json_extract(new.payload, '$.text')); END`);
      insertEvent(old, ev({ source: "claude", type: "user_said", payload: { text: "zebra" } }));
      for (const [source, type, payload] of SOURCES) insertEvent(old, ev({ source, type, payload } as any));
      expect(searchRawEvents(old, "zebra")).toHaveLength(1);
      old.close();

      for (let open = 1; open <= 2; open++) {
        const db = openDb(path);
        expect(searchRawEvents(db, "zebra")).toHaveLength(SOURCES.length + 1);
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("idempotent backfill does not duplicate on reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-fts-test-"));
    const path = join(dir, "t.db");
    try {
      const db1 = openDb(path);
      insertEvent(
        db1,
        ev({ source: "claude", type: "user_said", payload: { text: "hello from the first session" } }),
      );
      insertEvent(
        db1,
        ev({
          source: "gmail",
          type: "email_received",
          payload: { subject: "Hi", snippet: "hello there" },
        }),
      );
      const countBefore = (
        db1.query("SELECT COUNT(*) AS n FROM raw_events_fts").get() as { n: number }
      ).n;
      db1.close();

      const db2 = openDb(path);
      const countAfter = (
        db2.query("SELECT COUNT(*) AS n FROM raw_events_fts").get() as { n: number }
      ).n;
      expect(countAfter).toBe(countBefore);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes agent note_* events", () => {
    const db = makeDb();
    insertEvent(
      db,
      ev({
        source: "agent",
        type: "note_observation",
        payload: { text: "CLI silently falls back", kind: "observation", note_id: "n_xxx" },
      }),
    );
    const hits = searchRawEvents(db, "silently");
    expect(hits.length).toBe(1);
    expect(hits[0]!.source).toBe("agent");
    expect(hits[0]!.type).toBe("note_observation");
  });
});
