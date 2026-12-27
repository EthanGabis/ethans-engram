// Date-rooted coord scheme for navigating the memory tree.
//
//   29.5.2026          → a DAY            (lego D-2026-05-29)
//   29.5.2026.2        → the 2nd direct child of that day (cluster or loose event)
//   29.5.2026.2.3      → its 3rd direct child, and so on down the tree
//   W.29.5.2026        → the WEEK containing that date (canonicalizes internally)
//
// Rules:
//  - A coord is a date (`D.M.Y`) or a date + dotted path. Put `W.` in front of
//    ANY date to get its enclosing week — no boundary math for the caller.
//  - Path indices are 1-based, ordered by start_ts among a node's direct
//    children (parent_coord edges) — the same ordering the tree renderer uses.
//  - The date is stable. The path after it is a position, so it can change when the day is
//    narrated again.
//  - Human aliases (today / yesterday / this week / last week) are NOT parsed
//    here — resolve them to a date first, then parse.

import type { Database } from "bun:sqlite";
import { asofCutoff, getTZ } from "../clock";

export interface ParsedCoord {
  kind: "week" | "day" | "item";
  y: number;
  m: number;
  d: number;
  path: number[]; // empty for week & day
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Parse a canonical tree coord. Returns null for malformed input. */
export function parseTreeCoord(s: string): ParsedCoord | null {
  const m = s.trim().match(/^(W\.)?(\d{1,2})\.(\d{1,2})\.(\d{4})((?:\.\d+)*)$/);
  if (!m) return null;
  const isWeek = !!m[1];
  const d = Number(m[2]);
  const mo = Number(m[3]);
  const y = Number(m[4]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const path = m[5] ? m[5].split(".").filter(Boolean).map(Number) : [];
  if (isWeek && path.length) return null; // weeks have no in-path
  if (path.some((n) => n < 1)) return null; // 1-based
  return { kind: isWeek ? "week" : path.length ? "item" : "day", y, m: mo, d, path };
}

/** 29.5.2026 → "D-2026-05-29" */
export function dayLegoCoord(p: { y: number; m: number; d: number }): string {
  return `D-${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/** "D-2026-05-29" → "29.5.2026" ; "W-2026-05-24" → "W.24.5.2026". null otherwise. */
export function legoCoordToDate(legoCoord: string): string | null {
  const m = legoCoord.match(/^([DW])-(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const s = `${Number(m[4])}.${Number(m[3])}.${m[2]}`;
  return m[1] === "W" ? `W.${s}` : s;
}

/** Approx unix ts (noon UTC) for a date — safe for week-bucket containment. */
function dateTs(p: { y: number; m: number; d: number }): number {
  return Math.floor(Date.UTC(p.y, p.m - 1, p.d, 12, 0, 0) / 1000);
}

export interface LegoNode {
  coord: string;
  grain: string;
  start_ts: number;
  end_ts: number;
  summary: string | null;
  content: string | null;
}

export interface ResolveResult {
  /** The addressed node (a week lego, day lego, cluster, or atom). */
  node: LegoNode;
  /** Its direct children, time-ordered. Index+1 is the `.N` of a child's coord. */
  children: LegoNode[];
}

const COLS = "coord, grain, start_ts, end_ts, summary, content";

function getLego(db: Database, coord: string): LegoNode | null {
  const cut = asofCutoff();
  const row = db.prepare(`SELECT ${COLS} FROM legos WHERE coord = ?`).get(coord) as LegoNode | null;
  if (row && cut != null && row.start_ts >= cut) return null; // as-of read: node is in the future
  return row;
}

/** Direct children via parent_coord, time-ordered. The 1-based position here is
 *  exactly the `.N` in a coord path. */
function directChildren(db: Database, coord: string): LegoNode[] {
  const cut = asofCutoff();
  const cutSql = cut != null ? " AND start_ts < ?" : "";
  const params: (string | number)[] = cut != null ? [coord, cut] : [coord];
  return db
    .prepare(`SELECT ${COLS} FROM legos WHERE parent_coord = ? AND state = 'done'${cutSql} ORDER BY start_ts`)
    .all(...params) as LegoNode[];
}

/** The week lego whose [start,end) contains the date. */
function weekFor(db: Database, p: { y: number; m: number; d: number }): LegoNode | null {
  const ts = dateTs(p);
  const cut = asofCutoff();
  const wk = db
    .prepare(`SELECT ${COLS} FROM legos WHERE grain='week' AND start_ts <= ? AND end_ts > ? ORDER BY start_ts DESC LIMIT 1`)
    .get(ts, ts) as LegoNode | null;
  if (wk && cut != null && wk.start_ts >= cut) return null; // week entirely in the future
  return wk;
}

/** Days within a window, time-ordered (a week's children). */
function daysInWindow(db: Database, startTs: number, endTs: number): LegoNode[] {
  const cut = asofCutoff();
  const end = cut != null ? Math.min(endTs, cut) : endTs;
  return db
    .prepare(`SELECT ${COLS} FROM legos WHERE grain='day' AND start_ts >= ? AND start_ts < ? ORDER BY start_ts`)
    .all(startTs, end) as LegoNode[];
}

/** Resolve a parsed coord to its node + direct children. null if absent. */
export function resolveTreeCoord(db: Database, tc: ParsedCoord): ResolveResult | null {
  if (tc.kind === "week") {
    const wk = weekFor(db, tc);
    if (!wk) return null;
    return { node: wk, children: daysInWindow(db, wk.start_ts, wk.end_ts) };
  }
  // day or item: start at the day, walk the path by 1-based child index
  let node = getLego(db, dayLegoCoord(tc));
  if (!node) return null;
  let kids = directChildren(db, node.coord);
  for (const idx of tc.path) {
    const child = kids[idx - 1];
    if (!child) return null;
    node = child;
    kids = directChildren(db, node.coord);
  }
  return { node, children: kids };
}

/** Convenience: parse + resolve in one call. Date-coords (29.5.2026 / .2.3 /
 *  W.<date>) go through the positional resolver; a RAW lego coord (D-/W-/S-/A-/C-…)
 *  that isn't a date-coord resolves DIRECTLY by its stable `coord` column. The webui
 *  skeleton (skelAll) addresses atoms/clusters/sessions by their lego coord (lc), so
 *  /api/tree must resolve those too — otherwise child summaries come back empty. */
export function lookup(db: Database, coord: string): ResolveResult | null {
  const tc = parseTreeCoord(coord);
  if (tc) return resolveTreeCoord(db, tc);
  const node = getLego(db, coord);                       // raw lego coord (e.g. A-2026-05-11T11:45:50, S-…)
  if (!node) return null;
  const children = node.grain === "week"
    ? daysInWindow(db, node.start_ts, node.end_ts)
    : directChildren(db, node.coord);
  return { node, children };
}

/** Reverse: a stored lego coord (D-/W-/S-/A-…) → its date-coord path
 *  (29.5.2026 / 29.5.2026.2.3 / W.24.5.2026). Walks parent_coord up to the day,
 *  recording the 1-based sibling index at each level. null if unresolvable. */
export function legoToDateCoord(db: Database, legoCoord: string): string | null {
  const get = (c: string) =>
    db.prepare("SELECT coord, grain, parent_coord, start_ts FROM legos WHERE coord = ?").get(c) as
      | { coord: string; grain: string; parent_coord: string | null; start_ts: number }
      | null;
  const row = get(legoCoord);
  if (!row) return null;
  if (row.grain === "week" || row.grain === "day") return legoCoordToDate(legoCoord);
  const path: number[] = [];
  let cur = row;
  let guard = 0;
  while (cur.grain !== "day" && guard++ < 64) {
    const parent = cur.parent_coord;
    if (!parent) return null;
    const sibs = db
      .prepare("SELECT coord FROM legos WHERE parent_coord = ? AND state='done' ORDER BY start_ts")
      .all(parent) as Array<{ coord: string }>;
    const idx = sibs.findIndex((s) => s.coord === cur.coord);
    if (idx < 0) return null;
    path.unshift(idx + 1);
    const p = get(parent);
    if (!p) return null;
    cur = p;
  }
  if (cur.grain !== "day") return null;
  const date = legoCoordToDate(cur.coord);
  if (!date) return null;
  return path.length ? `${date}.${path.join(".")}` : date;
}

/** The date coord "D.M.YYYY" of the local day that contains `ts`. */
export function dateCoordOfTs(ts: number): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: getTZ(), year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts * 1000));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${Number(g("day"))}.${Number(g("month"))}.${g("year")}`;
}
