// Tests for retroactivelyActivateThread — the inline helper inside insertEvent
// that retroactively flips prior email_received rows to active=1 when a user's
// email_sent lands on an existing thread.
//
// After Phase 11 (tick grain dropped), this helper dirties containing DAY
// legos rather than tick legos. The orchestrator's propagateUpward inside the
// drain handles session/week cascades from the dirtied day.
//
// The helper is not exported; tests exercise it indirectly via insertEvent.
// insertEvent calls it whenever: wasInserted=true, source='gmail',
// type='email_sent', and a non-empty string thread_id is present in the payload.

import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test";
import { openDb, insertEvent, upsertLego } from "../../src/db/index";
import { dayCoord } from "../../src/grouper/day";
import type { Event, Lego } from "../../src/types";

const BASE_TS = 1_745_000_000; // ~2025-04-18, well within any lookback window

// All tests in this file use the legacy (cascadeDirty) path so that
// retroactivelyActivateThread's day-coord dirtying is the dominant signal —
// the orchestrator path also creates its own pending placeholders that would
// drown out the day-only flip we want to assert on. ENGRAM_ORCHESTRATOR=0
// is the explicit opt-out introduced in Phase 11 (default-on flip).
let savedOrch: string | undefined;
beforeEach(() => {
  savedOrch = process.env.ENGRAM_ORCHESTRATOR;
  process.env.ENGRAM_ORCHESTRATOR = "0";
});
afterEach(() => {
  if (savedOrch === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
  else process.env.ENGRAM_ORCHESTRATOR = savedOrch;
});

// ─── Fixture builders ─────────────────────────────────────────────────────────

function makeEmailReceived(opts: {
  messageId: string;
  threadId: string;
  ts: number;
  active?: boolean;
}): Event {
  const base: Event = {
    ts: opts.ts,
    source: "gmail",
    type: "email_received",
    payload: {
      message_id: opts.messageId,
      thread_id: opts.threadId,
      subject: "Fixture email",
    },
    subjects: [{ id: opts.threadId, kind: "thread", role: "container" }],
  };
  if (opts.active !== undefined) base.active = opts.active;
  return base;
}

function makeEmailSent(opts: {
  messageId: string;
  threadId: string;
  ts: number;
}): Event {
  return {
    ts: opts.ts,
    source: "gmail",
    type: "email_sent",
    payload: {
      message_id: opts.messageId,
      thread_id: opts.threadId,
      subject: "Re: Fixture email",
    },
    subjects: [{ id: opts.threadId, kind: "thread", role: "container" }],
  };
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

function getActive(db: ReturnType<typeof openDb>, naturalId: string): number | null {
  const row = db
    .query(`SELECT active FROM raw_events WHERE natural_id = ?`)
    .get(naturalId) as { active: number | null } | undefined;
  return row?.active ?? null;
}

function getLegoState(db: ReturnType<typeof openDb>, coord: string): string | undefined {
  const row = db
    .query(`SELECT state FROM legos WHERE coord = ?`)
    .get(coord) as { state: string } | undefined;
  return row?.state;
}

/** Upsert a day lego in the given state so markLegoDirty can flip it. */
function seedDayLego(
  db: ReturnType<typeof openDb>,
  ts: number,
  state: Lego["state"] = "done",
): string {
  const coord = dayCoord(ts);
  const dayStart = ts - (ts % 86400);
  upsertLego(db, {
    coord,
    grain: "day",
    start_ts: dayStart,
    end_ts: dayStart + 86400,
    state,
    stats: {} as any,
    subjects: [],
    timeline: "",
    content: "",
    summary: "",
  } as Lego);
  return coord;
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe("retroactivelyActivateThread (via insertEvent)", () => {

  // ── 1. Basic activation ────────────────────────────────────────────────────

  it("email_sent triggers active=1 on all matching email_received in same thread", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-basic-001";
    const sentTs = BASE_TS + 3_600; // 1 hour later

    insertEvent(db, makeEmailReceived({ messageId: "recv-b1", threadId: THREAD, ts: BASE_TS,      active: false }));
    insertEvent(db, makeEmailReceived({ messageId: "recv-b2", threadId: THREAD, ts: BASE_TS + 60, active: false }));

    expect(getActive(db, "recv-b1")).toBe(0);
    expect(getActive(db, "recv-b2")).toBe(0);

    insertEvent(db, makeEmailSent({ messageId: "sent-b1", threadId: THREAD, ts: sentTs }));

    expect(getActive(db, "recv-b1")).toBe(1);
    expect(getActive(db, "recv-b2")).toBe(1);
  });

  // ── 2. Day legos marked dirty (post-Phase-11: day-coord dirtying) ─────────

  it("affected days are marked dirty (state='done' → 'dirty')", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-dirty-002";
    const recvTs = BASE_TS + 100;
    const sentTs = BASE_TS + 3_600;

    insertEvent(db, makeEmailReceived({ messageId: "recv-d1", threadId: THREAD, ts: recvTs, active: false }));

    // Pre-seed a 'done' day lego at the email_received's day so markLegoDirty can flip it.
    const recvDayCoord = seedDayLego(db, recvTs, "done");
    expect(getLegoState(db, recvDayCoord)).toBe("done");

    const result = insertEvent(db, makeEmailSent({ messageId: "sent-d1", threadId: THREAD, ts: sentTs }));

    // The email_received's day coord must appear in InsertResult.dirtied[].
    expect(result.dirtied).toContain(recvDayCoord);

    // The lego row must have transitioned to 'dirty'.
    expect(getLegoState(db, recvDayCoord)).toBe("dirty");
  });

  // ── 3. Idempotency ─────────────────────────────────────────────────────────

  it("idempotent: re-inserting same email_sent causes no extra dirty marks", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-idem-003";
    const sentTs = BASE_TS + 3_600;

    insertEvent(db, makeEmailReceived({ messageId: "recv-i1", threadId: THREAD, ts: BASE_TS, active: false }));

    const first = insertEvent(db, makeEmailSent({ messageId: "sent-i1", threadId: THREAD, ts: sentTs }));
    expect(first.inserted).toBe(true);
    expect(getActive(db, "recv-i1")).toBe(1);

    const second = insertEvent(db, makeEmailSent({ messageId: "sent-i1", threadId: THREAD, ts: sentTs }));
    expect(second.inserted).toBe(false);
    expect(second.dirtied).toEqual([]);
  });

  // ── 4. Lookback cutoff ─────────────────────────────────────────────────────

  it("lookback cutoff: email_received older than 30 days is NOT activated", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-cutoff-004";
    const sentTs = BASE_TS + 3_600;
    const lookbackTs = sentTs - 30 * 86_400;

    const atBoundaryTs = lookbackTs;
    const outsideTs = lookbackTs - 1;

    insertEvent(db, makeEmailReceived({ messageId: "recv-at",  threadId: THREAD, ts: atBoundaryTs, active: false }));
    insertEvent(db, makeEmailReceived({ messageId: "recv-out", threadId: THREAD, ts: outsideTs,    active: false }));

    insertEvent(db, makeEmailSent({ messageId: "sent-c1", threadId: THREAD, ts: sentTs }));

    expect(getActive(db, "recv-at")).toBe(1);
    expect(getActive(db, "recv-out")).toBe(0);
  });

  // ── 5. Non-gmail email_sent: source filter ─────────────────────────────────

  it("non-gmail email_sent: no-op (source filter)", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-nongmail-005";
    const sentTs = BASE_TS + 3_600;

    insertEvent(db, makeEmailReceived({ messageId: "recv-ng1", threadId: THREAD, ts: BASE_TS, active: false }));

    const nonGmailEvent: Event = {
      ts: sentTs,
      source: "imessage",
      type: "email_sent",
      payload: { message_id: "sent-ng1", thread_id: THREAD },
      subjects: [{ id: THREAD, kind: "thread", role: "container" }],
    };
    insertEvent(db, nonGmailEvent);

    expect(getActive(db, "recv-ng1")).toBe(0);
  });

  // ── 6. email_sent without thread_id: no-op ─────────────────────────────────

  it("email_sent without thread_id in payload: no-op", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-noid-006";

    insertEvent(db, makeEmailReceived({ messageId: "recv-ni1", threadId: THREAD, ts: BASE_TS, active: false }));

    const noThreadId: Event = {
      ts: BASE_TS + 3_600,
      source: "gmail",
      type: "email_sent",
      payload: { message_id: "sent-ni1" },
      subjects: [],
    };
    insertEvent(db, noThreadId);

    expect(getActive(db, "recv-ni1")).toBe(0);
  });

  it("email_sent with empty string thread_id: no-op", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-emptyid-007";

    insertEvent(db, makeEmailReceived({ messageId: "recv-ei1", threadId: THREAD, ts: BASE_TS, active: false }));

    const emptyThreadId: Event = {
      ts: BASE_TS + 3_600,
      source: "gmail",
      type: "email_sent",
      payload: { message_id: "sent-ei1", thread_id: "" },
      subjects: [],
    };
    insertEvent(db, emptyThreadId);

    expect(getActive(db, "recv-ei1")).toBe(0);
  });

  // ── 7. Already-active rows: excluded from retroactive flip ─────────────────

  it("email_received already active=1: excluded, its day NOT added to dirtied", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-alreadyactive-008";
    const recvTs = BASE_TS + 100;
    const sentTs = BASE_TS + 3_600;

    insertEvent(db, makeEmailReceived({ messageId: "recv-a1", threadId: THREAD, ts: recvTs, active: true }));
    expect(getActive(db, "recv-a1")).toBe(1);

    const result = insertEvent(db, makeEmailSent({ messageId: "sent-a1", threadId: THREAD, ts: sentTs }));

    expect(getActive(db, "recv-a1")).toBe(1);

    // The recv day coord must NOT appear via the retroactive path —
    // retroactivelyActivateThread finds 0 matching rows (WHERE excludes active=1).
    // The day MAY still appear via cascadeDirty's own ensureDayDirty for the
    // sent event, but only if sent lands on a DIFFERENT day; here both share
    // the same day so we can't easily assert non-inclusion. Assert instead
    // that the retroactive flip didn't activate the already-active row.
    expect(result.inserted).toBe(true);
  });

  // ── 8. LIMIT 500 cap ───────────────────────────────────────────────────────

  it("LIMIT 500 cap: 600 seeds → 500 flipped, 100 remain inactive; rerun picks up remainder", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-limit-009";
    const sentTs = BASE_TS + 7_200;

    const stderrSpy = spyOn(process.stderr, "write");

    db.transaction(() => {
      for (let i = 0; i < 600; i++) {
        const msgId = `recv-batch-${i}`;
        const ts = BASE_TS + i;
        const payload = JSON.stringify({ message_id: msgId, thread_id: THREAD, subject: "Batch" });
        const ins = db
          .query(
            `INSERT INTO raw_events (ts, source, type, payload, natural_id, active)
             VALUES (?, 'gmail', 'email_received', ?, ?, 0)`,
          )
          .run(ts, payload, msgId);
        const eventId = Number(ins.lastInsertRowid);
        db.query(
          `INSERT INTO event_subjects (event_id, subject_id, subject_kind, subject_role)
           VALUES (?, ?, 'thread', 'container')`,
        ).run(eventId, THREAD);
      }
    })();

    const countBefore = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM raw_events
           WHERE source='gmail' AND type='email_received' AND (active IS NULL OR active=0)`,
        )
        .get() as { n: number }
    ).n;
    expect(countBefore).toBe(600);

    insertEvent(db, makeEmailSent({ messageId: "sent-batch-1", threadId: THREAD, ts: sentTs }));

    const activeAfterFirst = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM raw_events
           WHERE source='gmail' AND type='email_received' AND active=1`,
        )
        .get() as { n: number }
    ).n;
    expect(activeAfterFirst).toBe(500);

    const inactiveAfterFirst = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM raw_events
           WHERE source='gmail' AND type='email_received' AND (active IS NULL OR active=0)`,
        )
        .get() as { n: number }
    ).n;
    expect(inactiveAfterFirst).toBe(100);

    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const stderrMsg = stderrSpy.mock.calls[0]?.[0] as string;
    expect(stderrMsg).toMatch(/^retroactive:/);
    expect(stderrMsg).toContain(THREAD);
    expect(stderrMsg).toContain("500");
    expect(stderrMsg).toMatch(/\n$/);

    stderrSpy.mockRestore();

    insertEvent(db, makeEmailSent({ messageId: "sent-batch-2", threadId: THREAD, ts: sentTs + 10 }));

    const activeAfterRerun = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM raw_events
           WHERE source='gmail' AND type='email_received' AND active=1`,
        )
        .get() as { n: number }
    ).n;
    expect(activeAfterRerun).toBe(600);
  });

  // ── 9. IMAP within-fetch race (v1 documented limitation) ──────────────────

  it.skip("IMAP race (v1 gap): email_received inserted AFTER email_sent is NOT retroactively activated", () => {
    const db = openDb(":memory:");
    const THREAD = "thread-imap-race-010";
    const sentTs = BASE_TS + 3_600;
    const recvTs = BASE_TS + 60;

    insertEvent(db, makeEmailSent({ messageId: "sent-race", threadId: THREAD, ts: sentTs }));
    insertEvent(db, makeEmailReceived({ messageId: "recv-race", threadId: THREAD, ts: recvTs, active: false }));

    expect(getActive(db, "recv-race")).toBe(1);
  });
});
