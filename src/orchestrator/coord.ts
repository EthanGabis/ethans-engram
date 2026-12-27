// Coord serialization, parsing and disambiguation for the orchestrator.
//
// Coords use local time: D-YYYY-MM-DD, W-YYYY-MM-DD (the Sunday of the week), S-2026-05-15T20:55
// (minutes) for a session and seconds for an atom.
//
// Two atoms can start in the same second; the disambiguator then appends `~2`, `~3`, etc.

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
// serializeClusterCoord — `S-<startMinute>-<atomSetFingerprint>`.
// A cluster and its first inner cluster start with the same atom, so the minute alone gives both
// the same coord, and the upsert by coord would then overwrite one with the other. A parent's set
// of atoms always contains more than each child's, so the fingerprints differ. The minute keeps
// the coord sortable by time.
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
// Returns null for any other shape, including S-<unix_ts>.
// ---------------------------------------------------------------------------

export function parseCoord(coord: string): ParsedCoord | null {
  const aM = coord.match(/^A-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:~(\d+))?$/);
  if (aM) {
    const out: ParsedCoord = { grain: "atom", body: aM[1]! };
    if (aM[2]) out.disambig = parseInt(aM[2], 10);
    return out;
  }
  // Session: `S-<minute>`, `S-<minute>~<n>`, or `S-<minute>-<hex fingerprint>`. The fingerprint is
  // accepted but not returned; the start minute is all a caller needs.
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
// a wrong timestamp resolution.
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
