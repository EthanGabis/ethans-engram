// Tombstone + atom-remake (escape-edit reconcile, 2026-06-10).
// supersedeEvents must: tombstone by (source, natural_id); remake the covering
// atom from its remaining live events; delete an atom whose only event died;
// dirty the day; and be idempotent.

import { describe, expect, test } from "bun:test";
import { setupTestDb } from "./test-helpers";
import { supersedeEvents } from "../../src/orchestrator/supersede";
import { onEventInserted, closeReadyWindows } from "../../src/orchestrator/state-machine";
import type { Event } from "../../src/types";
import type { Database } from "bun:sqlite";

// Base time: far in the past so every window boundary has long passed.
const T0 = 1781000000;

// type defaults to agent_said for co-atom events: claude ATOM_RULES has
// freshStartTypes=["user_said"], so every user_said opens a NEW atom — only
// non-user events extend an existing one.
function insertClaudeEvent(db: Database, uuid: string, ts: number, text: string, type: string = "agent_said"): Event {
  const payload = JSON.stringify({ text, sessionId: "sess-1", uuid });
  const res = db
    .prepare(
      `INSERT INTO raw_events (ts, source, type, payload, natural_id, active)
       VALUES (?, 'claude', ?, ?, ?, 1)`,
    )
    .run(ts, type, payload, uuid);
  const event: Event = {
    id: Number(res.lastInsertRowid),
    ts,
    source: "claude",
    type,
    payload: JSON.parse(payload),
    active: true,
    subjects: [],
  };
  db.transaction(() => onEventInserted(db, event)).immediate();
  return event;
}

function atomCovering(db: Database, eventId: number): { coord: string; stats: string | null; state: string } | undefined {
  return db
    .prepare(
      `SELECT l.coord, l.stats, l.state
       FROM legos l, json_each(json_extract(l.stats, '$.event_ids')) ev
       WHERE l.grain='atom' AND ev.value = ? LIMIT 1`,
    )
    .get(eventId) as any;
}

describe("supersedeEvents", () => {
  test("tombstones the row; atom with remaining events is remade without it", () => {
    const db = setupTestDb();
    // Two events 10s apart in one session → one pending atom covering both.
    const e1 = insertClaudeEvent(db, "uuid-dead", T0, "the edited-away version");
    const e2 = insertClaudeEvent(db, "uuid-live", T0 + 10, "the kept message");
    const atomBefore = atomCovering(db, e1.id!);
    expect(atomBefore).toBeDefined();
    expect(atomCovering(db, e2.id!)!.coord).toBe(atomBefore!.coord);

    const res = supersedeEvents(db, "claude", ["uuid-dead"]);
    expect(res.tombstoned).toBe(1);
    expect(res.atomsRemade).toBe(1);
    expect(res.atomsDeleted).toBe(0);

    // raw row tombstoned, not deleted (append-only contract)
    const row = db.prepare(`SELECT superseded FROM raw_events WHERE id = ?`).get(e1.id!) as any;
    expect(row.superseded).toBe(1);

    // dead event is in NO atom; live event is covered by a (re-made) atom
    expect(atomCovering(db, e1.id!)).toBeFalsy();
    const remade = atomCovering(db, e2.id!);
    expect(remade).toBeDefined();
    const ids = JSON.parse(remade!.stats!).event_ids as number[];
    expect(ids).toEqual([e2.id!]);

    // day flipped dirty for re-narration
    expect(res.daysDirtied.length).toBe(1);
    const day = db.prepare(`SELECT state FROM legos WHERE coord = ?`).get(res.daysDirtied[0]!) as any;
    expect(day.state).toBe("dirty");
  });

  test("atom whose ONLY event died is deleted, day still re-narrates", () => {
    const db = setupTestDb();
    const e1 = insertClaudeEvent(db, "uuid-solo", T0, "typed then discarded");
    const atom = atomCovering(db, e1.id!);
    expect(atom).toBeDefined();

    const res = supersedeEvents(db, "claude", ["uuid-solo"]);
    expect(res.tombstoned).toBe(1);
    expect(res.atomsDeleted).toBe(1);
    expect(res.atomsRemade).toBe(0);
    expect(db.prepare(`SELECT 1 FROM legos WHERE coord = ?`).get(atom!.coord)).toBeNull();
    expect(res.daysDirtied.length).toBe(1);
  });

  test("two dead events in ONE atom → remade once from the survivor only", () => {
    const db = setupTestDb();
    const d1 = insertClaudeEvent(db, "uuid-d1", T0, "dead one");
    const d2 = insertClaudeEvent(db, "uuid-d2", T0 + 5, "dead two");
    const live = insertClaudeEvent(db, "uuid-keep", T0 + 10, "the keeper");
    expect(atomCovering(db, d1.id!)!.coord).toBe(atomCovering(db, live.id!)!.coord);

    const res = supersedeEvents(db, "claude", ["uuid-d1", "uuid-d2"]);
    expect(res.tombstoned).toBe(2);
    expect(res.atomsRemade).toBe(1);
    const remade = atomCovering(db, live.id!);
    expect(JSON.parse(remade!.stats!).event_ids).toEqual([live.id!]);
    expect(atomCovering(db, d1.id!)).toBeFalsy();
    expect(atomCovering(db, d2.id!)).toBeFalsy();
  });

  test("idempotent: re-superseding the same ids is a no-op", () => {
    const db = setupTestDb();
    insertClaudeEvent(db, "uuid-x", T0, "dead");
    insertClaudeEvent(db, "uuid-y", T0 + 10, "alive");
    const first = supersedeEvents(db, "claude", ["uuid-x"]);
    expect(first.tombstoned).toBe(1);
    const again = supersedeEvents(db, "claude", ["uuid-x", "uuid-never-existed"]);
    expect(again.tombstoned).toBe(0);
    expect(again.atomsRemade).toBe(0);
    expect(again.atomsDeleted).toBe(0);
  });

  test("event with no covering atom: tombstone only, nothing else", () => {
    const db = setupTestDb();
    // raw row only — never routed through onEventInserted (no atom exists)
    db.prepare(
      `INSERT INTO raw_events (ts, source, type, payload, natural_id, active)
       VALUES (?, 'claude', 'user_said', ?, 'uuid-orphan', 1)`,
    ).run(T0, JSON.stringify({ text: "loose", sessionId: "s", uuid: "uuid-orphan" }));
    const res = supersedeEvents(db, "claude", ["uuid-orphan"]);
    expect(res.tombstoned).toBe(1);
    expect(res.atomsRemade).toBe(0);
    expect(res.atomsDeleted).toBe(0);
    expect(res.daysDirtied.length).toBe(0);
  });

  test("remade pending atom flips dirty via closeReadyWindows (re-narration path intact)", () => {
    const db = setupTestDb();
    insertClaudeEvent(db, "uuid-gone", T0, "edited away");
    const live = insertClaudeEvent(db, "uuid-stays", T0 + 10, "kept");
    supersedeEvents(db, "claude", ["uuid-gone"]);
    // boundary long past → the remade pending atom must flip dirty
    db.transaction(() => closeReadyWindows(db, T0 + 100000)).immediate();
    const atom = atomCovering(db, live.id!);
    expect(atom!.state).toBe("dirty");
  });
});
