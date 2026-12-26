// Coord serialization, parsing, and disambiguation for the orchestrator.
//
// New coord format uses local-time datetime strings for human readability.
// Day and week coords are unchanged from production (D-YYYY-MM-DD, W-YYYY-MM-DD
// where W is the Sunday-of-week). Atom/session move from opaque
// `S-1778876100` to readable `S-2026-05-15T20:55` (minute precision for
// session, second precision for atom).
//
// Collision handling: if two atoms close in the same second (rare but possible
// for dense agent orchestration), the disambiguator appends `~2`, `~3`, etc.

import type { Database } from "bun:sqlite";
import { dateStrOf, getTZ, sundayDateOf, tsAtLocalMidnight } from "../clock";

export type Grain = "atom" | "session" | "day" | "week";

export interface ParsedCoord {
  grain: Grain;
  /** The body of the coord (the part after the prefix-dash).
   *  For atom/tick/session: the local datetime string.
   *  For day/week: the local date string (YYYY-MM-DD). */
  body: string;
  /** Disambiguator suffix if present (e.g., 2 for "~2"). */
  disambig?: number;
}

// ---------------------------------------------------------------------------
// serializeCoord — produce a coord string from grain + start timestamp.
// Returns the base coord (no disambiguator). If a collision is possible,
// pass the result through `disambiguate(db, coord)`.
// ---------------------------------------------------------------------------

export function serializeCoord(grain: Grain, startTs: number): string {
  switch (grain) {
    case "atom":
      return `A-${fmtLocalIsoSec(startTs)}`;
    case "session":
      return `S-${fmtLocalIsoMin(startTs)}`;
    case "day":
      return `D-${dateStrOf(startTs)}`;
    case "week":
      return `W-${sundayDateOf(startTs)}`;
  }
}

// ---------------------------------------------------------------------------
// serializeClusterCoord — CONTENT-ADDRESSED session/cluster coord:
//   `S-<startMinute>-<atomSetFingerprint>`.
// A DP node's first segment always starts at the node's own first atom, so a
// node and its first INTERNAL child share a start-minute. With the minute-only
// `serializeCoord("session", …)` form they get the SAME coord and MERGE in the
// DB (children are read back via `WHERE parent_coord=?`, and `upsertClusterLego`
// is upsert-by-coord — the child's row gets overwritten and its atoms orphan up
// to the parent). Appending the fingerprint makes a parent ≠ each of its
// children by construction (a parent's atom set strictly contains each child's),
// so the collision is impossible, not merely guarded. The minute prefix keeps
// the coord time-sortable + debuggable. parseCoord accepts the `-<hash>` suffix.
// ---------------------------------------------------------------------------
export function serializeClusterCoord(startTs: number, fingerprint: string): string {
  return `S-${fmtLocalIsoMin(startTs)}-${fingerprint}`;
}

/** Local time formatted as "YYYY-MM-DDTHH:mm:ss" in the configured TZ. */
function fmtLocalIsoSec(ts: number): string {
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: getTZ(),
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

/** Local time formatted as "YYYY-MM-DDTHH:mm" in the configured TZ. */
function fmtLocalIsoMin(ts: number): string {
  return fmtLocalIsoSec(ts).slice(0, 16);
}

// ---------------------------------------------------------------------------
// parseCoord — extract grain + body (+ optional disambiguator) from a coord.
// Returns null for unrecognized shapes. Strict regex per grain — old opaque
// format (S-1778876100, etc.) returns null since the new DB never has it.
// ---------------------------------------------------------------------------

export function parseCoord(coord: string): ParsedCoord | null {
  const aM = coord.match(/^A-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:~(\d+))?$/);
  if (aM) {
    const out: ParsedCoord = { grain: "atom", body: aM[1]! };
    if (aM[2]) out.disambig = parseInt(aM[2], 10);
    return out;
  }
  // Session: `S-<minute>` (legacy), `S-<minute>~<n>` (disambiguated), or
  // `S-<minute>-<hex fingerprint>` (content-addressed; the fingerprint is allowed
  // but not surfaced — body stays the start-minute, which is all any consumer needs).
  const sM = coord.match(/^S-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?:-[0-9a-f]+)?(?:~(\d+))?$/);
  if (sM) {
    const out: ParsedCoord = { grain: "session", body: sM[1]! };
    if (sM[2]) out.disambig = parseInt(sM[2], 10);
    return out;
  }
  const dM = coord.match(/^D-(\d{4}-\d{2}-\d{2})$/);
  if (dM) return { grain: "day", body: dM[1]! };
  const wM = coord.match(/^W-(\d{4}-\d{2}-\d{2})$/);
  if (wM) return { grain: "week", body: wM[1]! };
  return null;
}

// ---------------------------------------------------------------------------
// coordToTsRange — for D/W coords, returns [start, end) in unix seconds.
// For atom/tick/session, returns null — callers should query legos by coord
// to get the row's start_ts/end_ts (the row is authoritative; coord is only
// a display identifier for those grains).
// ---------------------------------------------------------------------------

export function coordToTsRange(coord: string): { start: number; end: number } | null {
  const parsed = parseCoord(coord);
  if (!parsed) return null;
  if (parsed.grain === "day") {
    const start = tsAtLocalMidnight(parsed.body);
    return { start, end: start + 86400 };
  }
  if (parsed.grain === "week") {
    const start = tsAtLocalMidnight(parsed.body);
    return { start, end: start + 7 * 86400 };
  }
  return null;
}

// ---------------------------------------------------------------------------
// disambiguate — append `~N` if the base coord already exists in legos.
// Called within the caller's active write transaction (no nested txn needed).
// Caps at 100 to prevent runaway loops — a collision rate this high indicates
// a bug elsewhere (probably wrong timestamp resolution).
// ---------------------------------------------------------------------------

export function disambiguate(db: Database, coord: string): string {
  let candidate = coord;
  let n = 2;
  while (n < 100) {
    const exists = db.prepare(`SELECT 1 FROM legos WHERE coord = ? LIMIT 1`).get(candidate);
    if (!exists) return candidate;
    candidate = `${coord}~${n}`;
    n++;
  }
  throw new Error(`coord disambiguation runaway: ${coord} has 100+ collisions`);
}
