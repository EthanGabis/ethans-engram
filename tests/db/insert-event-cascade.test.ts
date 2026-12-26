// insertEvent's `cascade` option (2026-06-07). Default true = the normal reactive
// path (creates atom/day/week placeholders). cascade:false = a PURE raw_events
// deposit (row only, no narration cascade) — used for bulk imports so
// out-of-window history doesn't create dirty day legos the catchup drain
// would narrate. The windowed rehydrate is the narration authority.

import { describe, it, expect } from "bun:test";
import { openDb, insertEvent } from "../../src/db";

const ev = (ts: number) =>
  ({
    ts,
    source: "claude" as const,
    type: "user_said",
    payload: { text: "hello world", uuid: `u-${ts}` },
    subjects: [{ id: "ethan", kind: "person" as const, role: "actor" as const }],
  }) as any;

describe("insertEvent — cascade option", () => {
  it("default (cascade on) creates narration placeholders", () => {
    const db = openDb(":memory:");
    const r = insertEvent(db, ev(1_700_000_000));
    expect(r.inserted).toBe(true);
    const legos = (db.query(`SELECT COUNT(*) AS n FROM legos`).get() as { n: number }).n;
    expect(legos).toBeGreaterThan(0); // atom + day + week placeholders
    db.close();
  });

  it("cascade:false deposits the raw_event but creates ZERO legos (the leak fix)", () => {
    const db = openDb(":memory:");
    const r = insertEvent(db, ev(1_700_000_000), { cascade: false });
    expect(r.inserted).toBe(true);
    expect((db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n).toBe(1); // row deposited
    expect((db.query(`SELECT COUNT(*) AS n FROM legos`).get() as { n: number }).n).toBe(0); // NO placeholders
    db.close();
  });

  it("subjects are still recorded under cascade:false (pure deposit, not skip-everything)", () => {
    const db = openDb(":memory:");
    insertEvent(db, ev(1_700_000_001), { cascade: false });
    expect((db.query(`SELECT COUNT(*) AS n FROM event_subjects`).get() as { n: number }).n).toBe(1);
    db.close();
  });
});
