// Tick grouper. Deterministic, bounded narration units.
//
// The tick is the atomic narration unit. Every event lands in a 15-minute window
// aligned to the unix epoch. No matter how long a session runs, each tick is
// always bounded in size — the narrator never sees more than ~15 min of
// messages in one call.
//
// Session legos roll up from tick summaries (not from raw events). So a 4-hour
// "session" that would have been 362 messages becomes ~16 tick narrations
// followed by one rollup narration of those 16 summaries.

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
