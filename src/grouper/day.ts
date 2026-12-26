// Day grouper. Groups items (sessions or anything with end_ts) by local
// calendar day in Israel time. Day coord is "D-YYYY-MM-DD".
//
// Same narrator function handles days — the timeline rows are child session
// summaries. A day is "closed" once `now` has advanced to the next local day.

import { dateStrOf, tsAtLocalMidnight } from "../clock";

export function dayCoord(ts: number): string {
  return `D-${dateStrOf(ts)}`;
}

export function groupByDay<T extends { start_ts: number }>(items: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const coord = dayCoord(it.start_ts);
    if (!out.has(coord)) out.set(coord, []);
    out.get(coord)!.push(it);
  }
  return out;
}

/** Unix-seconds window for a "D-YYYY-MM-DD" coord: [local-midnight, local-midnight+86400).
 *  DST-safe via clock.tsAtLocalMidnight. */
export function dayCoordToTsRange(coord: string): { start: number; end: number } | null {
  const m = coord.match(/^D-(\d{4}-\d{2}-\d{2})$/);
  if (!m) return null;
  const start = tsAtLocalMidnight(m[1]!);
  return { start, end: start + 86400 };
}
