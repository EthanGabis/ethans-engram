import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent, getRawEvents } from "../../src/db";
import { compileRulesToSqlPredicate } from "../../src/events/filter-rules";
import {
  addFilterRules,
  resetConfigCache,
  type FilterRule,
} from "../../src/config";

describe("getRawEvents honours filterSql", () => {
  // Isolate from the developer's real config — these tests pass an explicit
  // filterSql opt, so config should be irrelevant, but ENGRAM_CONFIG=/dev/null
  // guarantees the new "read filter_rules from config" default never bleeds
  // user-side rules into assertion data.
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "engram-filter-explicit-"));
    process.env.ENGRAM_CONFIG = join(scratch, "config.json");
    resetConfigCache();
  });
  afterEach(() => {
    delete process.env.ENGRAM_CONFIG;
    resetConfigCache();
    rmSync(scratch, { recursive: true, force: true });
  });

  test("excludes events matching a sender_domain rule", () => {
    const db = openDb(":memory:");
    insertEvent(db, {
      ts: 100,
      source: "gmail",
      type: "email_received",
      payload: { sender: "x@github.com", message_id: "a" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 200,
      source: "gmail",
      type: "email_received",
      payload: { sender: "x@friend.com", message_id: "b" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 300,
      source: "calendar",
      type: "message_received",
      payload: {
        sender: "x@github.com",
        uid: "wa-1",
        chat_kind: "dm",
        message_id: "c",
      },
      subjects: [],
    });

    const rule: FilterRule = {
      source: "gmail",
      match: { kind: "sender_domain", value: "github.com" },
      added_ts: 0,
    };
    const filterSql = compileRulesToSqlPredicate([rule]);
    const rows = getRawEvents(db, { since: 0, until: 9999, asc: true, filterSql });

    // naturalKey derives from payload.message_id for gmail and from
    // {source,ts,type,payload-json} hash  — see
    // src/db/index.ts:89-159. Don't pin exact ids; just assert the right
    // events survive the filter.
    expect(rows.map((r) => (r.payload as any).message_id)).toEqual(["b", "c"]);
  });

  test("an email without a sender or list id stays visible", () => {
    const db = openDb(":memory:");
    insertEvent(db, { ts: 100, source: "gmail", type: "email_received", payload: { message_id: "a" }, subjects: [] });
    const filterSql = compileRulesToSqlPredicate([
      { source: "gmail", match: { kind: "sender_email", value: "x@y.com" }, added_ts: 0 },
      { source: "gmail", match: { kind: "sender_domain", value: "y.com" }, added_ts: 0 },
      { source: "gmail", match: { kind: "list_id", value: "<l>" }, added_ts: 0 },
    ]);
    expect(getRawEvents(db, { since: 0, until: 9999, asc: true, filterSql })).toHaveLength(1);
  });

  test("empty rules → no-op (all events returned)", () => {
    const db = openDb(":memory:");
    insertEvent(db, {
      ts: 100,
      source: "gmail",
      type: "email_received",
      payload: { sender: "x@github.com", message_id: "a" },
      subjects: [],
    });
    const filterSql = compileRulesToSqlPredicate([]);
    const rows = getRawEvents(db, { since: 0, until: 9999, asc: true, filterSql });
    expect(rows).toHaveLength(1);
  });

});

describe("getRawEvents default-applies filter_rules from config", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "engram-filter-default-"));
    process.env.ENGRAM_CONFIG = join(scratch, "config.json");
    resetConfigCache();
  });
  afterEach(() => {
    delete process.env.ENGRAM_CONFIG;
    resetConfigCache();
    rmSync(scratch, { recursive: true, force: true });
  });

  test("rule in config hides matching events when caller passes no filterSql opt", async () => {
    const db = openDb(":memory:");
    insertEvent(db, {
      ts: 100,
      source: "gmail",
      type: "email_received",
      payload: { sender: "spam@github.com", message_id: "spam-1" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 200,
      source: "gmail",
      type: "email_received",
      payload: { sender: "alice@friend.com", message_id: "ok-1" },
      subjects: [],
    });

    // No filter rules yet → both events visible.
    let rows = getRawEvents(db, { since: 0, until: 9999, asc: true });
    expect(rows.map((r) => (r.payload as any).message_id).sort()).toEqual([
      "ok-1",
      "spam-1",
    ]);

    // Write a rule into config; getRawEvents picks it up automatically.
    const rule: FilterRule = {
      source: "gmail",
      match: { kind: "sender_domain", value: "github.com" },
      added_ts: 0,
    };
    await addFilterRules([rule]);
    resetConfigCache();

    rows = getRawEvents(db, { since: 0, until: 9999, asc: true });
    expect(rows.map((r) => (r.payload as any).message_id)).toEqual(["ok-1"]);
  });

  test("includeFiltered:true escape hatch returns hidden events for debug/admin paths", async () => {
    const db = openDb(":memory:");
    insertEvent(db, {
      ts: 100,
      source: "gmail",
      type: "email_received",
      payload: { sender: "spam@github.com", message_id: "spam-1" },
      subjects: [],
    });
    await addFilterRules([
      {
        source: "gmail",
        match: { kind: "sender_domain", value: "github.com" },
        added_ts: 0,
      },
    ]);
    resetConfigCache();

    // Default: hidden.
    expect(
      getRawEvents(db, { since: 0, until: 9999, asc: true }),
    ).toHaveLength(0);

    // Escape hatch: visible.
    const rows = getRawEvents(db, {
      since: 0,
      until: 9999,
      asc: true,
      includeFiltered: true,
    });
    expect(rows.map((r) => (r.payload as any).message_id)).toEqual(["spam-1"]);
  });

  test("explicit filterSql opt overrides config", async () => {
    const db = openDb(":memory:");
    insertEvent(db, {
      ts: 100,
      source: "gmail",
      type: "email_received",
      payload: { sender: "alice@friend.com", message_id: "ok-1" },
      subjects: [],
    });
    insertEvent(db, {
      ts: 200,
      source: "gmail",
      type: "email_received",
      payload: { sender: "spam@github.com", message_id: "spam-1" },
      subjects: [],
    });
    // Config rule hides github.com.
    await addFilterRules([
      {
        source: "gmail",
        match: { kind: "sender_domain", value: "github.com" },
        added_ts: 0,
      },
    ]);
    resetConfigCache();

    // Caller passes a different (preview) rule explicitly — that wins.
    const previewRule: FilterRule = {
      source: "gmail",
      match: { kind: "sender_domain", value: "friend.com" },
      added_ts: 0,
    };
    const rows = getRawEvents(db, {
      since: 0,
      until: 9999,
      asc: true,
      filterSql: compileRulesToSqlPredicate([previewRule]),
    });
    // Only friend.com is filtered (per the override); github.com survives
    // because the override REPLACED the config rule.
    expect(rows.map((r) => (r.payload as any).message_id)).toEqual(["spam-1"]);
  });
});
