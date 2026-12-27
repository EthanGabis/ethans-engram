// The membership rule of the hierarchy. `parentCoordOf` derives a lego's parent from its
// start_ts, without a DB lookup. All other membership queries use this module.
//
// A lego belongs to the period in which it starts:
//   - A session from Saturday 23:30 to Sunday 00:45 belongs to Saturday.
//   - The day D-2026-04-18 (a Saturday) belongs to the week of the Sunday before it,
//     W-2026-04-12.
//
// Tree:
//   week → [day]
//   day  → [session, atom]      (siblings under the day)
//   session → [atom]

import type { Database } from "bun:sqlite";
import type { Lego } from "../types";
import { dayCoord, dayCoordToTsRange } from "../grouper/day";
import { weekCoord, weekCoordToTsRange } from "../grouper/week";
import { parseLegoRow } from "./index";

/**
 * The calendar bounds of a parent, for the lookup of its children. Weeks and days are computed
 * from the coord, because a stored `end_ts` can be older than the full span. `whenAbsolute` in
 * src/cli/compact-view.ts does the same.
 */
function boundsFor(parent: Lego): { start: number; end: number } {
  if (parent.grain === "week") {
    const r = weekCoordToTsRange(parent.coord);
    if (r) return r;
  }
  if (parent.grain === "day") {
    const r = dayCoordToTsRange(parent.coord);
    if (r) return r;
  }
  return { start: parent.start_ts, end: parent.end_ts };
}

/**
 * THE canonical parent-coord function. Pure, no DB. Pass any lego and get
 * back the coord its parent WOULD have — regardless of whether that parent
 * currently exists as a row.
 */
export function parentCoordOf(lego: Pick<Lego, "grain" | "start_ts">): string | null {
  switch (lego.grain) {
    case "week":
      return null;
    case "day":
      return weekCoord(lego.start_ts);
    case "session":
      return dayCoord(lego.start_ts);
    case "atom":
      // Loose atom fallback: when propagateDirtyFromNarration finds no parent
      // session via DB lookup, it calls parentCoordOf to get the day coord so
      // the day still re-narrates with the updated atom content.
      return dayCoord(lego.start_ts);
    default:
      return null;
  }
}

/**
 * Grains that live under a given parent grain in the navigation tree.
 * A day has several child grains, so `childLegos` returns them in one list ordered by time.
 */
export function childGrainsFor(parentGrain: Lego["grain"]): Lego["grain"][] {
  switch (parentGrain) {
    case "week":
      return ["day"];
    case "day":
      return ["session", "atom"];
    case "session":
      return ["atom"];
    default:
      return [];
  }
}

/**
 * Unified children query. A child is any lego of the appropriate grain whose
 * start_ts falls in the parent's half-open range [start_ts, end_ts). For
 * day this gives sessions and loose atoms in one query, ordered by time.
 */
export function childLegos(db: Database, parent: Lego): Lego[] {
  const grains = childGrainsFor(parent.grain);
  if (grains.length === 0) return [];
  const { start, end } = boundsFor(parent);
  const placeholders = grains.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT * FROM legos
       WHERE grain IN (${placeholders})
         AND start_ts >= ? AND start_ts < ?
       ORDER BY start_ts ASC`,
    )
    .all(...grains, start, end) as any[];
  return rows.map(parseLegoRow);
}

/** Parent lego lookup via the canonical coord function. Returns undefined if
 *  the derived parent coord has no row yet (e.g. day exists but week isn't
 *  persisted) or if the lego has no parent (week, subject). */
export function parentLegoOf(db: Database, lego: Lego): Lego | undefined {
  const coord = parentCoordOf(lego);
  if (!coord) return undefined;
  const row = db.query(`SELECT * FROM legos WHERE coord = ?`).get(coord) as any;
  return row ? parseLegoRow(row) : undefined;
}
