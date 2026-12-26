// Per-process navigation cursor for the HTTP server.
//
// Module-level state, so all clients of one server share the cursor.
// The HTTP server holds `lastViewedCoord` in memory; read tools that
// resolve a lego call setCursor(); engram_prev / engram_next consult the
// cursor and fall back to "latest week or day" when unset (matching CLI
// behavior).
//
// The CLI does NOT use this module — it's HTTP-only. CLI's prev/next
// resolves anchor freshly from latest lego on every invocation.

let lastViewedCoord: string | undefined;

/** Read the current cursor; undefined when no read has set it yet. */
export function getCursor(): string | undefined {
  return lastViewedCoord;
}

/** Update the cursor. Read tools resolving a lego call this with the coord. */
export function setCursor(coord: string): void {
  lastViewedCoord = coord;
}
