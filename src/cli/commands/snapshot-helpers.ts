// Internal helpers for snapshot.ts. Kept separate so snapshot.ts doesn't
// grow a grab-bag of ad-hoc queries.

import type { Database } from "bun:sqlite";
import type { Lego } from "../../types";
import {
  getChildLegos,
  getParentLego,
  getPrevLego,
  getNextLego,
  getEventIdsForLego,
} from "../../db";

// Mirror of index.ts `showLego`. Inlined here so snapshot.ts doesn't need to
// import from cli/index.ts (which runs `main()` at import-time in some
// environments).
export function showLegoData(
  db: Database,
  lego: Lego,
): {
  lego: Lego;
  children: Lego[];
  parent?: Lego;
  prev?: Lego;
  next?: Lego;
  event_ids: string[];
} {
  const children = getChildLegos(db, lego);
  const parent = getParentLego(db, lego);
  const prev = getPrevLego(db, lego);
  const next = getNextLego(db, lego);
  const event_ids = getEventIdsForLego(db, lego);
  return { lego, children, parent, prev, next, event_ids };
}
