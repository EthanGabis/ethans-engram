// Tombstone + atom-remake for events whose source line was EDITED AWAY.
//
// The invariant (locked 2026-06-10): engram mirrors the source's CANONICAL
// state — "I edited a message → that message's atom gets remade with the
// edit." A Claude transcript line that fell off the live branch (escape-edit,
// see src/connectors/claude/canonical.ts) may already exist in raw_events
// (ingested before the edit happened). This module converges the DB:
//
//   1. TOMBSTONE — `raw_events.superseded = 1`. NOT deletion (raw_events is
//      append-only by contract; the tombstone keeps the audit trail) and NOT
//      `active = 0` (active is narration VOICE — grouper/atom.ts maps it to
//      passive; a superseded event must not narrate AT ALL).
//   2. REMAKE — the atom covering a tombstoned event is deleted and re-formed
//      from its remaining live events via onEventInserted (idempotent pending
//      placeholders; closeReadyWindows flips them dirty on the next tick since
//      their gap boundary is long past). An atom whose only event died is
//      simply deleted.
//   3. DIRTY UP — markContainerDirty on each affected day; the normal cascade
//      re-narrates day (which recomputes the DP cluster tree and sweeps stale
//      clusters) and then week.
//
// Convergence: whether the dead event was ingested before or after the edit,
// the end state is identical to a fresh read of the transcript. Re-running on
// already-tombstoned ids is a no-op.
//
// Read-path exclusion lives at the event-read chokepoints (rehydrate,
// recreate-grain, narrator-wrapper event fetch, display/search) via
// `superseded IS NOT 1` filters — see NOT_SUPERSEDED_SQL in src/db.

import type { Database } from "bun:sqlite";
import type { Event } from "../types";
import { dateStrOf, tsAtLocalMidnight } from "../clock";
import { serializeCoord } from "./coord";
import { deleteLego } from "./lego";
import { markContainerDirty, onEventInserted } from "./state-machine";

export interface SupersedeResult {
  /** events newly tombstoned this call (already-tombstoned ids don't count). */
  tombstoned: number;
  /** atoms deleted because their only event(s) died. */
  atomsDeleted: number;
  /** atoms deleted + re-formed from their remaining live events. */
  atomsRemade: number;
  /** day coords flipped dirty for re-narration. */
  daysDirtied: string[];
}

interface AtomRow {
  coord: string;
  stats: string | null;
}

/**
 * Tombstone the given events (by source + natural_id) and remake any atoms
 * that covered them. Runs in a single immediate transaction. Unknown /
 * already-tombstoned ids are skipped silently (idempotent).
 */
export function supersedeEvents(
  db: Database,
  source: string,
  naturalIds: string[],
): SupersedeResult {
  const result: SupersedeResult = {
    tombstoned: 0,
    atomsDeleted: 0,
    atomsRemade: 0,
    daysDirtied: [],
  };
  if (naturalIds.length === 0) return result;

  db.transaction(() => {
    // Phase 1 — tombstone every live row first, collecting raw_events ids.
    // (All tombstones land before any remake so an atom holding TWO dead
    // events is re-formed once, from genuinely-live events only.)
    const deadIds: number[] = [];
    const selectRow = db.prepare(
      `SELECT id FROM raw_events
       WHERE source = ? AND natural_id = ?
         AND (superseded IS NULL OR superseded = 0)`,
    );
    const tombstone = db.prepare(
      `UPDATE raw_events SET superseded = 1 WHERE id = ?`,
    );
    for (const nid of naturalIds) {
      const row = selectRow.get(source, nid) as { id: number } | undefined;
      if (!row) continue;
      tombstone.run(row.id);
      deadIds.push(row.id);
      result.tombstoned++;
    }
    if (deadIds.length === 0) return;

    // Phase 2 — find the atoms covering the tombstoned events (unique).
    const coveringAtom = db.prepare(
      `SELECT l.coord, l.stats
       FROM legos l, json_each(json_extract(l.stats, '$.event_ids')) ev
       WHERE l.grain = 'atom' AND ev.value = ?
       LIMIT 1`,
    );
    const atoms = new Map<string, AtomRow>();
    for (const id of deadIds) {
      const atom = coveringAtom.get(id) as AtomRow | undefined;
      if (atom) atoms.set(atom.coord, atom);
    }

    // Phase 3 — remake each affected atom from its remaining LIVE events.
    const liveEventRow = db.prepare(
      `SELECT id, ts, source, type, payload, active FROM raw_events
       WHERE id = ? AND (superseded IS NULL OR superseded = 0)`,
    );
    const dirtyDays = new Set<string>();
    for (const atom of atoms.values()) {
      const eventIds: number[] = atom.stats
        ? (JSON.parse(atom.stats).event_ids ?? [])
        : [];
      // The atom is re-formed, not patched: delete the lego, then re-walk its
      // surviving events through onEventInserted (idempotent pending-atom
      // creation — the standard re-ingest path, so boundaries follow
      // ATOM_RULES exactly as a fresh read would).
      deleteLego(db, atom.coord);
      let recreated = false;
      for (const id of eventIds) {
        const row = liveEventRow.get(id) as
          | { id: number; ts: number; source: string; type: string; payload: string; active: number | null }
          | undefined;
        if (!row) continue; // tombstoned (this batch or earlier) — stays out
        const event: Event = {
          id: row.id,
          ts: row.ts,
          source: row.source,
          type: row.type,
          payload: JSON.parse(row.payload),
          active: row.active === null ? undefined : row.active === 1,
          subjects: [],
        };
        onEventInserted(db, event);
        recreated = true;
        dirtyDays.add(serializeCoord("day", tsAtLocalMidnight(dateStrOf(row.ts))));
      }
      if (recreated) result.atomsRemade++;
      else result.atomsDeleted++;
      // The atom's own day must re-narrate even when nothing was recreated
      // (the dead thread has to vanish from the day's tree + narration).
      const atomDay = atomCoordDay(db, atom.coord, eventIds);
      if (atomDay) dirtyDays.add(atomDay);
    }

    for (const day of dirtyDays) {
      if (markContainerDirty(db, day)) result.daysDirtied.push(day);
    }
  }).immediate();

  return result;
}

/** Day coord for a (possibly just-deleted) atom — derived from any of its
 *  event timestamps (events outlive the lego row). */
function atomCoordDay(db: Database, _coord: string, eventIds: number[]): string | null {
  for (const id of eventIds) {
    const row = db.prepare(`SELECT ts FROM raw_events WHERE id = ?`).get(id) as
      | { ts: number }
      | undefined;
    if (row) return serializeCoord("day", tsAtLocalMidnight(dateStrOf(row.ts)));
  }
  return null;
}
