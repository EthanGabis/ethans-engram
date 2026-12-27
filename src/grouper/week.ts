// Week grouper. Groups items by the calendar week in the configured time zone; a week starts on
// Sunday. Week coord is "W-YYYY-MM-DD", the date of that Sunday.

import { sundayDateOf, tsAtLocalMidnight } from "../clock";

export function weekCoord(ts: number): string {
  return `W-${sundayDateOf(ts)}`;
}

export function groupByWeek<T extends { start_ts: number }>(items: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const coord = weekCoord(it.start_ts);
    if (!out.has(coord)) out.set(coord, []);
    out.get(coord)!.push(it);
  }
  return out;
}

/** Unix-seconds window for a "W-YYYY-MM-DD" coord: [sunday-midnight, sunday-midnight+7d).
 *  DST-safe via clock.tsAtLocalMidnight. */
export function weekCoordToTsRange(coord: string): { start: number; end: number } | null {
  const m = coord.match(/^W-(\d{4}-\d{2}-\d{2})$/);
  if (!m) return null;
  const start = tsAtLocalMidnight(m[1]!);
  return { start, end: start + 7 * 86400 };
}
