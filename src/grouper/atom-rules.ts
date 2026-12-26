// Per-source atom detection rules. The data driving the centralized detector
// in src/grouper/atom.ts. Adding a new source = one new entry here. No new
// code path required.
//
// Locked decision: atom detection is CENTRALIZED.
// Connectors stay pure ingestors and do NOT participate in atom detection.

import type { AtomRule } from "../types";

export const ATOM_RULES: Record<string, AtomRule> = {
  // claude: gap-bounded by 15min OR new user_said OR 10-event cap (whichever fires first).
  // The 10-event cap keeps dense agent orchestration turns (where one user prompt produces
  // 40+ agent messages) tractable for the narrator. freshStartTypes splits on user→agent
  // transitions (every new user prompt starts a fresh atom).
  claude:   { kind: 'gap',    scopePath: 'payload.sessionId', gapSec: 900, freshStartTypes: ['user_said'], maxEvents: 10 },
  // gmail: no cap — emails are slow enough that the 15-min gap closes atoms naturally.
  gmail:    { kind: 'gap',    scopePath: 'payload.thread_id', gapSec: 900 },
  git:      { kind: 'atomic' },
  calendar: { kind: 'atomic' },
  agent:    { kind: 'atomic' },
  // Life-modalities (additive; never present in production data — rules never fire on
  // prod). Burst sources are gap-scoped by the local-date `day` key (stamped in
  // lb-costume) to keep the atom count tractable; sms scopes per conversation;
  // calendar/health = one event per atom.
  sms:      { kind: 'gap',    scopePath: 'payload.chat_id', gapSec: 900,   maxEvents: 15 },
  call:     { kind: 'gap',    scopePath: 'payload.day',     gapSec: 3600,  maxEvents: 8 },
  note:     { kind: 'gap',    scopePath: 'payload.day',     gapSec: 14400, maxEvents: 6 },
  photo:    { kind: 'gap',    scopePath: 'payload.day',     gapSec: 3600,  maxEvents: 12 },
  push:     { kind: 'gap',    scopePath: 'payload.day',     gapSec: 1800,  maxEvents: 25 },
  health:   { kind: 'atomic' },
};

/** Read a dot-path into an object. Returns undefined if any segment missing. */
export function readScopePath(event: Record<string, unknown>, path: string): string | undefined {
  const parts = path.split('.');
  let cur: unknown = event;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}
