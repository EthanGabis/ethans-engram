// Session grouper. Pure function: given a stream of message events and a
// "now" timestamp, return the sessions that have CLOSED (no activity for
// INACTIVITY_SEC before now). Sessions are time-proximity clusters — a
// session ends whenever the gap to the next event exceeds INACTIVITY_SEC.
//
// This is agnostic to source or Claude sessionId. A 50-hour Claude thread
// naturally breaks into many Engram sessions via this rule.
//
// Only ACTIVE events form sessions. Passive events (inbound email, scheduled
// calendar fires) are filtered out before clustering — they'd otherwise keep
// sessions "alive" overnight from 24/7 notifications.

import type { Event } from "../types";
import { isActiveEvent } from "../events/predicates";
import { splitTicks, type Tick } from "./tick";

export const INACTIVITY_SEC = 45 * 60; // 45 minutes of silence closes a session (was 15 — spec-aligned 2026-05-22)

/**
 * Hard upper bound on session DURATION (start to most-recent event), in
 * seconds. When extending a pending session would push its duration past
 * this cap, the new event creates a fresh session instead — and the prior
 * session sits unextended until INACTIVITY_SEC closes it naturally.
 *
 * Why this exists: without a cap, a 5-hour continuous coding push becomes
 * a single session with 30+ atom-bearing ticks. The session narrator's
 * input timeline grows to 20K+ tokens, the model fails to compress, and
 * it produces 8K+ token verbose enumerations that either truncate
 * mid-JSON or read as unusable walls of text.
 *
 * 2 hours is the empirically-chosen sweet spot:
 *   - Long enough to capture coherent multi-hour focused work
 *   - Short enough to keep the timeline under ~10K tokens
 *   - Aligns with human working-block patterns (most people take a real
 *     break within 2 hours)
 *
 * Only used by the orchestrator's ensureSessionForEvent
 * (src/orchestrator/state-machine.ts). The legacy session detector
 * (closedSessions in this file) does NOT apply this cap — it uses pure
 * inactivity clustering. That's fine; the legacy path is being retired.
 */
export const MAX_SESSION_SEC = 2 * 3600; // 2 hours hard cap on session duration

export interface Session {
  id: string; // deterministic from first tick start — "S-<unix>"
  start_ts: number;
  end_ts: number;
  events: Event[];
}

/**
 * Split a stream of events into proximity clusters anchored on TICKS,
 * not raw events. Boundaries are therefore TICK_SEC-aligned by construction
 * (start_ts = first tick's start, end_ts = last tick's end_ts which is
 * exclusive / aligned).
 *
 * Clustering rule: walk consecutive (occupied) ticks and split whenever the
 * gap between them exceeds INACTIVITY_SEC. The predicate is strict `>`, so
 * two ticks separated by EXACTLY INACTIVITY_SEC still MERGE into a single
 * session. With INACTIVITY_SEC = 45 min = 3 × TICK_SEC, three empty ticks
 * between two occupied ticks gives gap = 3×TICK_SEC = INACTIVITY_SEC (merge),
 * and four or more empty ticks (gap > INACTIVITY_SEC) split.
 */
export function splitSessions(events: Event[]): Session[] {
  const active = events.filter((e) => isActiveEvent(e));
  if (active.length === 0) return [];
  const ticks = splitTicks(active);
  if (ticks.length === 0) return [];

  const sessions: Session[] = [];
  let current: Tick[] = [ticks[0]!];
  for (let i = 1; i < ticks.length; i++) {
    const prev = ticks[i - 1]!;
    const tick = ticks[i]!;
    const gap = tick.start_ts - prev.end_ts;
    if (gap > INACTIVITY_SEC) {
      sessions.push(toSessionFromTicks(current));
      current = [tick];
    } else {
      current.push(tick);
    }
  }
  sessions.push(toSessionFromTicks(current));
  return sessions;
}

/**
 * Return sessions that are closed as of `now` — last event is older than
 * the inactivity window. Sessions still within the window are "live" and
 * not yet ready to narrate.
 */
export function closedSessions(events: Event[], now: number): Session[] {
  const all = splitSessions(events);
  return all.filter((s) => now - s.end_ts > INACTIVITY_SEC);
}

function toSessionFromTicks(ticks: Tick[]): Session {
  const start = ticks[0]!.start_ts;
  const end = ticks.at(-1)!.end_ts;
  return {
    id: `S-${start}`,
    start_ts: start,
    end_ts: end,
    events: ticks.flatMap((t) => t.events),
  };
}
