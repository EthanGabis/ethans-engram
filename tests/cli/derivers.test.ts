import { describe, it, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setSimulatedTime } from "../../src/clock";
import {
  deriveReciprocity,
  deriveHomeActions,
  deriveHomeActionsFromState,
  getLastReadContext,
  computeAlerts,
  deriveSessionId,
} from "../../src/cli/workspace-derivers";
import type { WorkspaceAlert, WorkspaceReciprocity } from "../../src/cli/workspace";

const SCHEMA_PATH = join(import.meta.dir, "../../src/db/schema.sql");

function openTestDb(): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(SCHEMA_PATH, "utf-8"));
  return db;
}

function insertRawEvent(
  db: Database,
  source: string,
  type: string,
  ts: number,
  payload: object = {}
): void {
  db.run(
    `INSERT INTO raw_events (source, type, ts, payload) VALUES (?, ?, ?, ?)`,
    [source, type, ts, JSON.stringify(payload)]
  );
}

function insertLego(
  db: Database,
  coord: string,
  grain: string,
  state: string = "done"
): void {
  const now = Math.floor(Date.now() / 1000);
  db.run(
    `INSERT INTO legos (coord, grain, start_ts, end_ts, state, stats, subjects, timeline, content, summary, updated_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [coord, grain, now - 3600, now, state, "{}", "[]", "[]", "test content", "test summary", now]
  );
}

describe("deriveReciprocity", () => {
  let db: Database;

  beforeEach(() => {
    db = openTestDb();
    setSimulatedTime(Math.floor(Date.now() / 1000));
  });

  it("counts agent_read at ts-3s (outside 2s exclusion window)", () => {
    const now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
    insertRawEvent(db, "agent", "agent_read", now - 3, {
      cmd: "today",
      kind: "lego_read",
      session_id: "p_test",
    });
    const rc = deriveReciprocity(db, "p_test");
    expect(rc.reads).toBe(1);
    expect(rc.deposits).toBe(0);
  });

  it("excludes agent_read at ts=now (within 2s exclusion window)", () => {
    const now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
    insertRawEvent(db, "agent", "agent_read", now, {
      cmd: "today",
      kind: "lego_read",
      session_id: "p_test",
    });
    const rc = deriveReciprocity(db, "p_test");
    expect(rc.reads).toBe(0);
    expect(rc.deposits).toBe(0);
  });

  it("counts note_observation at ts-5s (outside exclusion window)", () => {
    const now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
    insertRawEvent(db, "agent", "note_observation", now - 5, {
      text: "some note",
      session_id: "p_test",
    });
    const rc = deriveReciprocity(db, "p_test");
    expect(rc.reads).toBe(0);
    expect(rc.deposits).toBe(1);
  });

  it("includes pre-Phase-0 events (no session_id) as fallback", () => {
    const now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
    insertRawEvent(db, "agent", "agent_read", now - 3, { cmd: "today" });
    const rc = deriveReciprocity(db, "p_test");
    expect(rc.reads).toBe(1);
  });
});

describe("deriveHomeActions", () => {
  let db: Database;

  beforeEach(() => {
    db = openTestDb();
    const now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
  });

  it("returns exactly 5 base actions for empty DB", () => {
    const actions = deriveHomeActions(db);
    expect(actions.length).toBe(5);
    expect(actions.map((a) => a.name)).toEqual(["TODAY", "WEEK", "SEARCH", "SKILL", "WRITE"]);
  });

  it("adds NARRATE when a stale lego exists", () => {
    insertLego(db, "D-2026-04-20", "day", "dirty");
    const actions = deriveHomeActions(db);
    expect(actions.length).toBe(6);
    expect(actions.some((a) => a.name === "NARRATE")).toBe(true);
  });

  it("adds DEPOSIT when reads > 0 and deposits === 0 in last 15 min", () => {
    const now = Math.floor(Date.now() / 1000);
    // deriveHomeActions calls deriveReciprocity without sessionId — counts globally
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "today",
      kind: "lego_read",
      session_id: "p_test",
    });
    const actions = deriveHomeActions(db);
    expect(actions.some((a) => a.name === "DEPOSIT")).toBe(true);
  });

  it("does NOT add DEPOSIT when no reads in last 15 min", () => {
    const actions = deriveHomeActions(db);
    expect(actions.some((a) => a.name === "DEPOSIT")).toBe(false);
    expect(actions.length).toBe(5);
  });
});

describe("getLastReadContext", () => {
  let db: Database;
  let now: number;

  beforeEach(() => {
    db = openTestDb();
    now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
  });

  it("resolves grain alias 'session' to latest session lego", () => {
    insertLego(db, "S-1776701514", "session");
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "session",
      kind: "lego_read",
      session_id: "p_test",
    });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.source_coord).toBe("S-1776701514");
    expect(Array.isArray(ctx.event_ids)).toBe(true);
  });

  it("resolves explicit coord from agent_read payload", () => {
    insertLego(db, "S-1776701514", "session");
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "S-1776701514",
      kind: "lego_read",
      session_id: "p_test",
    });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.source_coord).toBe("S-1776701514");
  });

  it("returns empty for write command (cmd='note')", () => {
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "note",
      kind: "lego_read",
      session_id: "p_test",
    });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.event_ids).toEqual([]);
    expect(ctx.source_coord).toBeNull();
  });

  it("returns empty when no recent agent_read exists", () => {
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.event_ids).toEqual([]);
    expect(ctx.source_coord).toBeNull();
  });

  it("walks back past non-resolving reads to find a resolvable one", () => {
    // Seed a day lego at D-2026-04-20 so that mid-oldest read resolves.
    insertLego(db, "D-2026-04-20", "day");
    insertRawEvent(db, "agent", "agent_read", now - 10, {
      cmd: "W-2026-04-19",
      kind: "lego_read",
      session_id: "p_test",
    });
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "D-2026-04-20",
      kind: "lego_read",
      session_id: "p_test",
    });
    // 'coverage' is classified as kind='coverage', not 'lego_read', so it's
    // pre-filtered at SQL — should be skipped by the loop entirely.
    insertRawEvent(db, "agent", "agent_read", now - 1, {
      cmd: "coverage",
      kind: "coverage",
      session_id: "p_test",
    });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.source_coord).toBe("D-2026-04-20");
  });

  it("excludes events from a different session_id", () => {
    insertLego(db, "S-1776701514", "session");
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "S-1776701514",
      kind: "lego_read",
      session_id: "p_other_shell",
    });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.event_ids).toEqual([]);
    expect(ctx.source_coord).toBeNull();
  });

  it("includes pre-Phase-0 events (no session_id) as fallback", () => {
    insertLego(db, "S-1776701514", "session");
    insertRawEvent(db, "agent", "agent_read", now - 5, { cmd: "S-1776701514" });
    const ctx = getLastReadContext(db, "p_test");
    expect(ctx.source_coord).toBe("S-1776701514");
  });
});

describe("deriveHomeActionsFromState", () => {
  it("returns 7 actions when a stale warn alert + deposits===0 reads>0", () => {
    const alerts: WorkspaceAlert[] = [
      { severity: "warn", text: "1 stale lego — run `engram dirty` to list" },
    ];
    const reciprocity: WorkspaceReciprocity = { reads: 2, deposits: 0 };
    const actions = deriveHomeActionsFromState(alerts, reciprocity);
    expect(actions.length).toBe(7);
    const names = actions.map((a) => a.name);
    expect(names).toEqual(["TODAY", "WEEK", "SEARCH", "SKILL", "WRITE", "NARRATE", "DEPOSIT"]);
  });

  it("returns only 5 base actions when no alerts and no activity", () => {
    const actions = deriveHomeActionsFromState([], { reads: 0, deposits: 0 });
    expect(actions.length).toBe(5);
    expect(actions.map((a) => a.name)).toEqual(["TODAY", "WEEK", "SEARCH", "SKILL", "WRITE"]);
  });
});

describe("computeAlerts", () => {
  let db: Database;

  beforeEach(() => {
    db = openTestDb();
    setSimulatedTime(Math.floor(Date.now() / 1000));
  });

  it("does not emit reads-without-follow-up alert (removed — reciprocity covers it)", () => {
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 100; i++) {
      insertRawEvent(db, "agent", "agent_read", now - i * 10, { cmd: "test" });
    }
    const alerts = computeAlerts(db);
    const hasReadsAlert = alerts.some((a) => /reads? without.*follow-up/i.test(a.text));
    expect(hasReadsAlert).toBe(false);
  });

  it("still emits dirty-lego alert when dirty legos exist (regression guard)", () => {
    insertLego(db, "D-2026-04-20", "day", "dirty");
    const alerts = computeAlerts(db);
    const hasDirtyAlert = alerts.some((a) => /stale lego.*engram dirty/i.test(a.text));
    expect(hasDirtyAlert).toBe(true);
  });

  it("returns empty array for clean DB", () => {
    const alerts = computeAlerts(db);
    expect(alerts).toEqual([]);
  });
});

describe("deriveSessionId", () => {
  let db: Database;
  let now: number;

  beforeEach(() => {
    db = openTestDb();
    now = Math.floor(Date.now() / 1000);
    setSimulatedTime(now);
  });

  it("returns payload.session_id of most-recent agent event when present", () => {
    insertRawEvent(db, "agent", "agent_read", now - 5, {
      cmd: "today",
      kind: "lego_read",
      session_id: "p_99999",
      note_id: "r_x",
    });
    expect(deriveSessionId(db)).toBe("p_99999");
  });

  it("falls back to natural_id for pre-Phase-0 events that lack session_id", () => {
    db.run(
      `INSERT INTO raw_events (source, type, ts, payload, natural_id) VALUES (?, ?, ?, ?, ?)`,
      ["agent", "agent_read", now - 5, JSON.stringify({ cmd: "today" }), "r_legacy_id"],
    );
    expect(deriveSessionId(db)).toBe("r_legacy_id");
  });

  it("mints fresh s_<ts36> when no agent events in 15-min window", () => {
    const sid = deriveSessionId(db);
    expect(sid).toMatch(/^s_[0-9a-z]+$/);
  });

  it("prefers payload.session_id over natural_id when both exist", () => {
    db.run(
      `INSERT INTO raw_events (source, type, ts, payload, natural_id) VALUES (?, ?, ?, ?, ?)`,
      [
        "agent",
        "agent_read",
        now - 5,
        JSON.stringify({ cmd: "today", session_id: "p_explicit" }),
        "r_should_be_ignored",
      ],
    );
    expect(deriveSessionId(db)).toBe("p_explicit");
  });
});
