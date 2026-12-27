// Tombstones and atom rebuilds for messages that were edited away.
//
// The memory mirrors the current state of its source. A Claude transcript line that is no longer on
// the live branch (see src/connectors/claude/canonical.ts) can already be in raw_events. For it:
//
//   1. Tombstone: `raw_events.superseded = 1`. Not a delete, because raw_events is append-only, and
//      not `active = 0`, because that only changes the voice of the narration.
//   2. Rebuild: the atom that covers the event is deleted and formed again from its live events with
//      onEventInserted. The next tick marks it dirty. An atom without other events is only deleted.
//   3. Mark each affected day dirty. The normal cascade then narrates the day and the week.
//
// The result is the same whether the event was stored before or after the edit, and a second run
// changes nothing.
//
// Every reader of events excludes these rows with `superseded IS NOT 1` (NOT_SUPERSEDED_SQL).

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
    // Tombstone every row first, so an atom with two dead events is rebuilt once, from live events
    // only.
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

    // Find the atoms that cover the tombstoned events.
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

    // Rebuild each affected atom from its live events.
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
