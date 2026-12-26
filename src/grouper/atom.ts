// Centralized atom detector. Pure function — no I/O, no async, no DB access.
// Reads ATOM_RULES[event.source] and applies the matching pattern.
//
// Locked decision: atom detection is CENTRALIZED.
// Connectors stay pure ingestors. All atom logic lives here.

import type { Atom, Event } from "../types";
import { ATOM_RULES, readScopePath } from "./atom-rules";

interface OpenAtomState {
  source: string;
  scope_key: string | null;
  start_ts: number;
  end_ts: number;
  event_ids: number[];
  voice: 'active' | 'passive';
  first_event_id: number;
  /** Most recent value at `rule.sameAuthorField` (for per-author atom boundary). */
  lastAuthor?: string;
}

function finalize(s: OpenAtomState): Atom {
  return {
    coord: `A-${s.first_event_id}`,
    source: s.source,
    scope_key: s.scope_key,
    start_ts: s.start_ts,
    end_ts: s.end_ts,
    event_ids: s.event_ids.slice(),
    voice: s.voice,
    state: 'closed',
  };
}

export function detectAtoms(events: Event[]): Atom[] {
  // Sort defensively — caller MAY pass sorted but the detector is the contract point.
  const sorted = events.slice().sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    return (a.id ?? 0) - (b.id ?? 0);
  });

  const out: Atom[] = [];
  const openByScope = new Map<string, OpenAtomState>();

  for (const event of sorted) {
    if (event.id === undefined) {
      throw new Error(`detectAtoms: event missing id (source=${event.source}, ts=${event.ts})`);
    }
    const rule = ATOM_RULES[event.source];
    if (!rule) {
      throw new Error(`detectAtoms: no rule for source '${event.source}'. Add to ATOM_RULES.`);
    }

    if (rule.kind === 'atomic') {
      out.push({
        coord: `A-${event.id}`,
        source: event.source,
        scope_key: null,
        start_ts: event.ts,
        end_ts: event.ts,
        event_ids: [event.id],
        voice: event.active ? 'active' : 'passive',
        state: 'closed',
      });
      continue;
    }

    // gap-based
    const scopeKey = readScopePath(event as unknown as Record<string, unknown>, rule.scopePath!);
    if (scopeKey === undefined) {
      console.warn(`detectAtoms: ${event.source} event id=${event.id} missing ${rule.scopePath}; skipping`);
      continue;
    }

    const key = `${event.source}|${scopeKey}`;
    const current = openByScope.get(key);

    let close = false;
    if (current) {
      const gap = event.ts - current.end_ts;
      if (gap > rule.gapSec!) close = true;
      if (
        !close &&
        rule.freshStartTypes?.includes(event.type) &&
        current.event_ids.length > 0
      ) {
        close = true;
      }
      // Event-count cap — forces splitting of unusually long sessions
      // (e.g., dense agent orchestration turns with no user-prompt breaks)
      // so each atom stays narratable in one Hermes call.
      if (
        !close &&
        rule.maxEvents !== undefined &&
        current.event_ids.length >= rule.maxEvents
      ) {
        close = true;
      }
      // Same-author boundary — a new author in the same scope closes the
      // current atom. Makes each atom a single sliver from one speaker
      // rather than a multi-author bundle.
      if (!close && rule.sameAuthorField) {
        const newAuthor = readScopePath(
          event as unknown as Record<string, unknown>,
          rule.sameAuthorField,
        );
        if (current.lastAuthor !== undefined && newAuthor !== current.lastAuthor) {
          close = true;
        }
      }
    }

    if (current && close) {
      out.push(finalize(current));
      openByScope.delete(key);
    }

    let working = openByScope.get(key);
    if (!working) {
      working = {
        source: event.source,
        scope_key: scopeKey,
        start_ts: event.ts,
        end_ts: event.ts,
        event_ids: [event.id],
        voice: event.active ? 'active' : 'passive',
        first_event_id: event.id,
      };
      openByScope.set(key, working);
    } else {
      working.event_ids.push(event.id);
      working.end_ts = event.ts;
      if (event.active && working.voice === 'passive') working.voice = 'active';
    }
  }

  // Flush remaining open atoms — end-of-input closes them.
  for (const s of openByScope.values()) out.push(finalize(s));

  // Sort output by (start_ts ASC, coord ASC) per PRD output format.
  out.sort((a, b) => {
    if (a.start_ts !== b.start_ts) return a.start_ts - b.start_ts;
    return a.coord < b.coord ? -1 : a.coord > b.coord ? 1 : 0;
  });
  return out;
}

/**
 * Atoms that have closed as of `now`. Mirrors closedSessions shape
 * so replay()'s per-loop rhythm can pump atoms through the same
 * "ready to narrate" gate as sessions.
 *
 * Closure semantics (the ONLY correct closure signal):
 *   - atomic-kind sources (git, calendar, agent): instantly closed at ingest
 *     (rule.kind === "atomic" — gap is 0; the inactivity window has always elapsed).
 *   - gap-kind sources (claude, gmail): closed once
 *     `now > end_ts + gapSec` — the atom's inactivity window has elapsed in
 *     wall-clock time, irrespective of whether the source stream is bounded.
 *
 * IMPORTANT: do NOT filter on `a.state` here. detectAtoms() flushes EVERY
 * remaining open atom as state='closed' at end-of-input. A `state !== 'closed'`
 * guard would be dead code today and would silently mask correctness regressions
 * if a future detectAtoms refactor began preserving open state. The
 * inactivity-window-elapsed check is the only correct closure signal because
 * it's the only check that's independent of how detectAtoms terminates its
 * stream traversal.
 *
 * Closure parity check: this matches the closedSessions pattern
 * (both use a "now-vs-end_ts" wall-clock gate, never the underlying grouper's
 * internal state field) — see src/grouper/session.ts:68 closedSessions for
 * the same shape.
 */
export function closedAtoms(events: Event[], now: number): Atom[] {
  const all = detectAtoms(events);
  return all.filter((a) => {
    const rule = ATOM_RULES[a.source];
    if (!rule) return false;
    if (rule.kind === "atomic") return true;
    return now > a.end_ts + (rule.gapSec ?? 0);
  });
}
