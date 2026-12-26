// Canonical membership rule for the lego hierarchy. One pure function
// (`parentCoordOf`) derives a lego's parent coord from its start_ts — no DB
// lookup needed. All other membership queries (children, parent-lookup) route
// through this module so there is ONE source of truth.
//
// Start-anchor convention:
//   - A session starting Saturday 23:30 belongs to Saturday (its start day),
//     even if it ends Sunday 00:45. No double-claim across periods.
//   - A day lego D-2026-04-18 (Saturday) belongs to the week whose Sunday
//     precedes Apr 18 — W-2026-04-12, not W-2026-04-19.
//   - A tick belongs to the day it starts in (ticks are 15-min aligned, so
//     the start/end tie-break only matters on midnight-exact boundaries).
//
// Grain tree (simplified):
//   week → [day]
//   day  → [session, atom]      (siblings under day)
//   session → [atom]            (lateral overlap — same start-in-window rule)

import type { Database } from "bun:sqlite";
import type { Lego } from "../types";
import { dayCoord, dayCoordToTsRange } from "../grouper/day";
import { weekCoord, weekCoordToTsRange } from "../grouper/week";
import { parseLegoRow } from "./index";

/**
 * Derive the true calendar bounds of a parent for children lookup. For week
 * and day legos we compute from the coord so legacy rows with stale `end_ts`
 * (e.g. a week narrated before its full span was known) still return the
 * complete set of children. Defense-in-depth against persisted-bound drift.
 * Mirrors the `whenAbsolute` fix in src/cli/compact-view.ts.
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
 * `day → [session, tick]` returns both child grains so `childLegos` can
 * emit sessions and ticks in a single time-ordered list.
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
 * day → [session, tick, atom] this yields all three grains in one query,
 * ordered by time. For session → [tick, atom], it yields ticks and loose
 * atoms whose start fell inside the session window (lateral overlap — same rule).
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
