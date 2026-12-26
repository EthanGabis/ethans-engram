// Tests for recreateGrain — the third primitive between mark-dirty and
// full-rehydrate. Used when a structural rule changes the SHAPE of a
// grain (boundaries) and existing legos need to be reconstructed under
// the new rule.

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import { recreateGrain } from "../../src/orchestrator/recreate-grain";
import { onEventInserted } from "../../src/orchestrator/state-machine";
import { _resetTZForTest } from "../../src/clock";
import type { Event } from "../../src/types";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
beforeEach(() => {
  db = setupTestDb();
});

function insertRawEvent(db: Database, e: Partial<Event> & { ts: number; source: string; type: string }): number {
  const stmt = db.prepare(`
    INSERT INTO raw_events (ts, source, type, payload, active)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `);
  const active = e.active === false ? 0 : (e.active === true ? 1 : null);
  const row = stmt.get(e.ts, e.source, e.type, JSON.stringify(e.payload ?? {}), active) as { id: number };
  return row.id;
}

function makeAndInsertEvent(ts: number, type: string = "agent_said", active: boolean = true): Event {
  const id = insertRawEvent(db, { ts, source: "claude", type, payload: { sessionId: "s1" }, active });
  return { id, ts, source: "claude", type, payload: { sessionId: "s1" }, subjects: [], active };
}

describe("recreateGrain", () => {
  it("wipes target grain + parents, recreates from raw_events, preserves atoms", () => {
    // Set up: events that form 1 atom, 1 day, 1 week (no tick/session in new arch)
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    onEventInserted(db, makeAndInsertEvent(t0));
    onEventInserted(db, makeAndInsertEvent(t0 + 30));

    // Mark everything done so we can verify recreate wipes them
    db.prepare(`UPDATE legos SET state='done' WHERE state='pending'`).run();
    const doneCount = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE state='done'`).get() as { n: number }).n;
    expect(doneCount).toBeGreaterThan(0);

    // Recreate days in a wide window
    const result = recreateGrain(db, "day", { since: 0, until: t0 + 10 * 86400 });

    // Should have wiped day+week (2 grain types) but kept atoms
    // (idempotency check prevents atom re-creation).
    expect(result.legosWiped).toBeGreaterThan(0);
    const atomsAfter = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom' AND state='done'`).get() as { n: number }).n;
    expect(atomsAfter).toBeGreaterThan(0);  // atoms preserved

    // Days/weeks should be back, but as pending (just-recreated)
    const daysPending = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='day' AND state='pending'`).get() as { n: number }).n;
    expect(daysPending).toBe(1);
    const weeksPending = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='week' AND state='pending'`).get() as { n: number }).n;
    expect(weeksPending).toBe(1);
  });

  it("idempotent atoms — re-walking events doesn't duplicate done atoms", () => {
    // The rehydrate-idempotency fix means recreateGrain CAN walk over events
    // covered by done atoms without creating duplicates.
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    onEventInserted(db, makeAndInsertEvent(t0));
    onEventInserted(db, makeAndInsertEvent(t0 + 30));
    db.prepare(`UPDATE legos SET state='done' WHERE grain='atom'`).run();
    const atomsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;

    // Recreate sessions — walks all events, but atoms shouldn't duplicate
    recreateGrain(db, "session", { since: 0, until: t0 + 10 * 86400 });

    const atomsAfter = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;
    expect(atomsAfter).toBe(atomsBefore);  // No duplicates!
  });

  it("scoped to window — events outside window are not processed", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    // Event WAY before the recreate window
    onEventInserted(db, makeAndInsertEvent(t0 - 30 * 86400));
    // Event inside the window
    onEventInserted(db, makeAndInsertEvent(t0));
    db.prepare(`UPDATE legos SET state='done' WHERE state='pending'`).run();

    const daysBefore = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='day'`).get() as { n: number }).n;
    expect(daysBefore).toBe(2);  // 2 separate days

    // Recreate the t0 calendar day. The window MUST be midnight-aligned: a day
    // lego starts at local midnight, so a mid-day `since` (t0 = 17:00) wouldn't
    // cover the day at all and it wouldn't be wiped. Snap to midnight.
    const t0Midnight = Math.floor(Date.UTC(2026, 4, 15, 0, 0, 0) / 1000);
    const result = recreateGrain(db, "day", { since: t0Midnight, until: t0Midnight + 86400 });

    // The old-window day is preserved (start_ts < since, not wiped)
    // The t0 day was wiped and re-created
    expect(result.eventsProcessed).toBe(1);
    const daysAfter = db.prepare(`SELECT state FROM legos WHERE grain='day' ORDER BY start_ts`).all() as Array<{ state: string }>;
    expect(daysAfter.length).toBe(2);
    expect(daysAfter[0]!.state).toBe("done");                          // old day, untouched
    expect(["pending", "dirty"]).toContain(daysAfter[1]!.state);       // recreated day (pending: the re-walk rebuilds the placeholder; V7 arrival doesn't dirty)
  });

  it("parentsToWipe override — wipe only target grain (days kept as row)", () => {
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    onEventInserted(db, makeAndInsertEvent(t0));
    db.prepare(`UPDATE legos SET state='done' WHERE state='pending'`).run();

    const daysBefore = (db.prepare(`SELECT state FROM legos WHERE grain='day'`).get() as { state: string }).state;
    expect(daysBefore).toBe("done");

    // Recreate sessions only — days/weeks NOT wiped this time
    recreateGrain(db, "session", { since: 0, until: t0 + 10 * 86400, parentsToWipe: ["session"] });

    // Day row still exists (we didn't wipe it). State may be 'dirty' because
    // onEventInserted marks days dirty as a side effect when walking events
    // — that's the KNOWN LIMITATION (see recreate-grain.ts header). The
    // test ensures the day was NOT WIPED (row preserved); marking-dirty is
    // harmless because next drain will re-narrate from current children.
    const daysRow = db.prepare(`SELECT state FROM legos WHERE grain='day'`).get() as { state: string } | undefined;
    expect(daysRow).toBeDefined();  // row preserved (not wiped + recreated)
    expect(["done", "dirty"]).toContain(daysRow!.state);
  });

  it("empty window returns 0/0 result", () => {
    const result = recreateGrain(db, "session", { since: 1000, until: 2000 });
    expect(result.legosWiped).toBe(0);
    expect(result.eventsProcessed).toBe(0);
  });

  it("walks events through affectsNarration — filtered events skipped", () => {
    // Insert an email AND an agent_read infrastructure event in the same window.
    // agent_read should be skipped by affectsNarration.
    const t0 = Math.floor(Date.UTC(2026, 4, 15, 17, 0, 0) / 1000);
    insertRawEvent(db, { ts: t0, source: "agent", type: "agent_read", payload: { verb: "find" } });
    insertRawEvent(db, { ts: t0 + 10, source: "gmail", type: "email_received", payload: { thread_id: "xyz", sender: "a@x.com", subject: "hi" }, active: true });

    const result = recreateGrain(db, "session", { since: t0 - 1, until: t0 + 86400 });
    expect(result.eventsProcessed).toBe(2);  // both walked

    // Both events have grain placeholders created (or skipped) but only the
    // email_received contributes to cascade (agent_read returns false from affectsNarration)
    const atoms = (db.prepare(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom'`).get() as { n: number }).n;
    // gmail/email_received → atom (agent_read does NOT)
    expect(atoms).toBeLessThanOrEqual(1);
  });
});
