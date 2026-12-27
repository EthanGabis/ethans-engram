// Groups events into 15-minute windows aligned to the unix epoch. Ticks are not stored as legos;
// splitSessions() uses them to find the gaps between sessions and to align session boundaries.

import type { Event } from "../types";

export const TICK_SEC = 15 * 60; // 15 min, aligned to epoch

export interface Tick {
  id: string; // T-<unix start>
  start_ts: number; // inclusive
  end_ts: number; // exclusive (start + TICK_SEC)
  events: Event[];
}

export function tickStart(ts: number): number {
  return Math.floor(ts / TICK_SEC) * TICK_SEC;
}

/** Group events by aligned 15-min window. Empty windows are not emitted. */
export function splitTicks(events: Event[]): Tick[] {
  if (events.length === 0) return [];
  const sorted = events.slice().sort((a, b) => a.ts - b.ts);
  const byStart = new Map<number, Event[]>();
  for (const e of sorted) {
    const start = tickStart(e.ts);
    if (!byStart.has(start)) byStart.set(start, []);
    byStart.get(start)!.push(e);
  }
  const out: Tick[] = [];
  const starts = [...byStart.keys()].sort((a, b) => a - b);
  for (const start of starts) {
    out.push({
      id: `T-${start}`,
      start_ts: start,
      end_ts: start + TICK_SEC,
      events: byStart.get(start)!,
    });
  }
  return out;
}
