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
      // so each atom fits in one model call.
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
 * Atoms that have closed as of `now`, for replay()'s loop.
 *
 *   - atomic sources (git, calendar, agent): closed at ingest (gap is 0).
 *   - gap sources (claude, gmail): closed once `now > end_ts + gapSec`.
 *
 * Do not test `a.state` here: detectAtoms() marks every remaining open atom closed when its input
 * ends, so the state says nothing about time. closedSessions (src/grouper/session.ts) uses the
 * same clock test.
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
