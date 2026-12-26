import type { Database } from "bun:sqlite";
import type { Lego } from "../types";
import { parentCoordOf } from "./membership";
import { markLegoDirty } from "./index";

/**
 * Propagate dirty upward after a lego narration completes.
 *
 * Atom re-narrations change session inputs — sessions read child atom CONTENT
 * via fractal compression. So an atom content change must mark its containing
 * session dirty, which then re-cascades up the fractal (session → day → week).
 *
 * Sessions are inactivity-delimited (not derivable from start_ts via a pure
 * coord function), so parentCoordOf("atom") returns dayCoord — wrong here for
 * an atom that lives inside a session. We look the containing session up in
 * the DB instead. If no session row covers this atom (loose atom, or session
 * never persisted), fall back to the parent day so day/week still cascade.
 *
 * contentChanged=true  → parent is marked dirty (fresh narration produced new content)
 * contentChanged=false → no-op (reuse-persist; content unchanged)
 *
 * Grain rules:
 *   atom    → parent = containing session (DB-resolved); fallback = day
 *   session → parent = dayCoord(start_ts)
 *   day     → parent = weekCoord(start_ts)
 *   week    → no parent
 *   actor   → no structural parent
 */
export function propagateDirtyFromNarration(
  db: Database,
  lego: Pick<Lego, "grain" | "start_ts">,
  contentChanged: boolean,
): void {
  if (!contentChanged) return;

  if (lego.grain === "atom") {
    // A session contains an atom iff session.start_ts <= atom.start_ts < session.end_ts.
    // Matches the childLegos rule (see src/db/membership.ts).
    const session = db
      .query(
        `SELECT coord FROM legos
          WHERE grain = 'session'
            AND start_ts <= ? AND end_ts > ?
          ORDER BY start_ts ASC LIMIT 1`,
      )
      .get(lego.start_ts, lego.start_ts) as { coord: string } | undefined;
    if (session) {
      markLegoDirty(db, session.coord);
      return;
    }
    // Loose atom — no parent session. Fall through to dirty the day directly
    // so the day re-narrates with the new loose-atom content.
  }

  const parent = parentCoordOf(lego);
  if (!parent) return;
  markLegoDirty(db, parent);
}
