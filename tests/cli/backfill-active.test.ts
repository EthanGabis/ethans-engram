import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent } from "../../src/db";
import { runBackfillActive } from "../../src/cli/commands/backfill-active";
import { resetConfigCache } from "../../src/config";

let tmpDir: string;
let cfgPath: string;
let dbPath: string;

beforeEach(() => {
  resetConfigCache();
  tmpDir = join(tmpdir(), `engram-backfill-${Date.now()}`);
  mkdirSync(join(tmpDir, ".engram"), { recursive: true });
  cfgPath = join(tmpDir, ".engram", "config.json");
  dbPath = join(tmpDir, ".engram", "engram.db");
  process.env.ENGRAM_CONFIG = cfgPath;
});

afterEach(() => {
  resetConfigCache();
  delete process.env.ENGRAM_CONFIG;
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe("backfill-active — empty DB", () => {
  it("returns {tagged:0, skipped:0} on empty DB", async () => {
    writeFileSync(cfgPath, JSON.stringify({
      user: { primary: { email: "p.marlowe@example.com", name: "Paul Marlowe" }, timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    const result = await runBackfillActive({ dbPath });
    expect(result.tagged).toBe(0);
    expect(result.skipped).toBe(0);
  });
});

describe("backfill-active — gmail events, no identity", () => {
  it("skips gmail events when no primary set; still tags claude and calendar", async () => {
    // No user.primary in config → identity resolves to null
    writeFileSync(cfgPath, JSON.stringify({
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));

    const db = openDb(dbPath);
    insertEvent(db, {
      ts: 1000,
      source: "gmail",
      type: "email_received",
      payload: { sender: "boss@example.com", to: ["p.marlowe@example.com"] },
      subjects: [],
    });
    insertEvent(db, {
      ts: 1001,
      source: "gmail",
      type: "email_received",
      payload: { sender: "someone@example.com", to: ["other@example.com"] },
      subjects: [],
    });
    insertEvent(db, {
      ts: 1002,
      source: "claude",
      type: "message",
      payload: { text: "hello" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 1003,
      source: "calendar",
      type: "event_added",
      payload: { title: "standup" },
      subjects: [],
    });
    db.close();

    const result = await runBackfillActive({ dbPath });
    // gmail events skipped (no identity), claude + calendar tagged
    expect(result.skipped).toBe(2);
    expect(result.tagged).toBe(2);

    const db2 = openDb(dbPath);
    const rows = db2.query("SELECT source, active FROM raw_events ORDER BY ts ASC").all() as Array<{ source: string; active: number | null }>;
    db2.close();

    expect(rows[0]).toMatchObject({ source: "gmail", active: null });
    expect(rows[1]).toMatchObject({ source: "gmail", active: null });
    expect(rows[2]).toMatchObject({ source: "claude", active: 1 });
    expect(rows[3]).toMatchObject({ source: "calendar", active: 0 });
  });
});

describe("backfill-active — gmail with identity", () => {
  it("correctly tags gmail from/to user, third-party, calendar, claude", async () => {
    writeFileSync(cfgPath, JSON.stringify({
      user: { primary: { email: "p.marlowe@example.com", name: "Paul Marlowe" }, timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));

    const db = openDb(dbPath);
    // from primary
    insertEvent(db, {
      ts: 1000,
      source: "gmail",
      type: "email_sent",
      payload: { sender: "p.marlowe@example.com", to: ["boss@example.com"] },
      subjects: [],
    });
    // to primary
    insertEvent(db, {
      ts: 1001,
      source: "gmail",
      type: "email_received",
      payload: { sender: "boss@example.com", to: ["p.marlowe@example.com"] },
      subjects: [],
    });
    // third party, not involving user
    insertEvent(db, {
      ts: 1002,
      source: "gmail",
      type: "email_received",
      payload: { sender: "alice@example.com", to: ["bob@example.com"] },
      subjects: [],
    });
    // calendar
    insertEvent(db, {
      ts: 1003,
      source: "calendar",
      type: "event_added",
      payload: { title: "standup" },
      subjects: [],
    });
    // claude
    insertEvent(db, {
      ts: 1004,
      source: "claude",
      type: "message",
      payload: { text: "hello" },
      subjects: [],
    });
    db.close();

    const result = await runBackfillActive({ dbPath });
    expect(result.tagged).toBe(5);
    expect(result.skipped).toBe(0);

    const db2 = openDb(dbPath);
    const rows = db2.query("SELECT source, active FROM raw_events ORDER BY ts ASC").all() as Array<{ source: string; active: number | null }>;
    db2.close();

    expect(rows[0]).toMatchObject({ source: "gmail", active: 1 }); // from primary
    expect(rows[1]).toMatchObject({ source: "gmail", active: 1 }); // to primary
    expect(rows[2]).toMatchObject({ source: "gmail", active: 0 }); // third party
    expect(rows[3]).toMatchObject({ source: "calendar", active: 0 });
    expect(rows[4]).toMatchObject({ source: "claude", active: 1 });
  });
});

describe("backfill-active — idempotent re-run", () => {
  it("returns {tagged:0} on second run when all rows already correct", async () => {
    writeFileSync(cfgPath, JSON.stringify({
      user: { primary: { email: "p.marlowe@example.com", name: "Paul Marlowe" }, timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));

    const db = openDb(dbPath);
    insertEvent(db, {
      ts: 1000,
      source: "gmail",
      type: "email_sent",
      payload: { sender: "p.marlowe@example.com", to: ["boss@example.com"] },
      subjects: [],
    });
    insertEvent(db, {
      ts: 1001,
      source: "claude",
      type: "message",
      payload: { text: "hello" },
      subjects: [],
    });
    db.close();

    // First run
    const first = await runBackfillActive({ dbPath });
    expect(first.tagged).toBe(2);

    // Second run — all rows already at correct value
    const second = await runBackfillActive({ dbPath });
    expect(second.tagged).toBe(0);
  });
});

describe("backfill-active — dirty legos", () => {
  it("marks done legos dirty after tagging", async () => {
    writeFileSync(cfgPath, JSON.stringify({
      user: { primary: { email: "p.marlowe@example.com", name: "Paul Marlowe" }, timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));

    const db = openDb(dbPath);
    insertEvent(db, {
      ts: 1000,
      source: "claude",
      type: "message",
      payload: { text: "hello" },
      subjects: [],
    });
    // Insert a done day lego using the actual schema columns
    const now = Math.floor(Date.now() / 1000);
    db.query(
      `INSERT INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
       VALUES ('D-2026-04-01', 'day', 1743465600, 1743551999, 'done', '{}', '[]', '[]', 'content', 'summary', ?)`,
    ).run(now);
    db.close();

    await runBackfillActive({ dbPath });

    const db2 = openDb(dbPath);
    const lego = db2.query("SELECT state FROM legos WHERE coord = 'D-2026-04-01'").get() as { state: string };
    db2.close();

    expect(lego.state).toBe("dirty");
  });
});
