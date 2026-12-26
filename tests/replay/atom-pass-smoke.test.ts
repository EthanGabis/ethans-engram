// Atom-pass smoke test (Task 1.4).
//
// Verifies that replay() can close + narrate atoms end-to-end on a tiny
// fixture using a stub atom narrator. Catches DB schema mismatches and
// confirms atom legos land in the legos table exactly where Phase 2 expects
// to read them from.
//
// Design: two claude events form one atom (user_said opens, agent_said
// extends). The atom closes once now > end_ts + 900s (claude gapSec).
// All higher-grain budgets are capped at 0 so the test is scoped to the
// atom pass exclusively.
//
// Year-verification fires at module-load time (before any test body runs)
// so a misconfigured clock is caught early.

import { describe, it, expect } from "bun:test";
import { openDb, insertEvent } from "../../src/db/index";
import { replay } from "../../src/replay/service";
import type { Event } from "../../src/types";
import type { AtomCallOutcome } from "../../src/narrate/ollama-json";

// 2026-05-22T10:00:00Z — same as dirty-propagation-atom.test.ts for consistency.
const BASE_TS = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000);

// Year-verification: must fire before any real test logic.
const BASE_ISO = new Date(BASE_TS * 1000).toISOString();
expect(BASE_ISO).toContain("2026");
if (!BASE_ISO.startsWith("2026")) {
  throw new Error(`BASE_TS year-check failed: ${BASE_ISO}`);
}

function makeDb() {
  return openDb(":memory:");
}

function noop() {}

// ---------------------------------------------------------------------------
// Stub atom callOllamaOverride.
//
// narrateAtomGrain calls callOllamaForAtom, then parseStrictJson + validateInlineCites.
// The stub returns valid JSON with proper cite format so the full narration
// path (parse → validate → resolveAtomCites → sanitize → upsertLego) runs
// without any real Ollama call.
//
// Cite format: every sentence must start with #N, every item 1..N must be
// cited in at least one sentence (requireCoverage=true for atom grain).
// With 2 events in the fixture, the stub covers both items.
// ---------------------------------------------------------------------------

const STUB_RAW_JSON = JSON.stringify({
  summary: "#1, #2 User greeted the agent and received a response.",
  sentences: [
    "#1 The user said hi.",
    "#2 The agent replied hello.",
  ],
});

const stubCallOllamaForAtom = async (): Promise<AtomCallOutcome> => ({
  ok: true,
  result: {
    raw: STUB_RAW_JSON,
    ms: 1,
    loadDurationMs: 0,
    evalCount: 0,
    promptEvalCount: 0,
  },
});

// ---------------------------------------------------------------------------
// Test: two claude events → one atom lego persisted as grain='atom' state='done'
// ---------------------------------------------------------------------------

describe("replay() — atom pass smoke", () => {
  it("narrates two claude events as a closed atom and persists it as grain='atom' state='done'", async () => {
    const db = makeDb();

    // Insert raw events via insertEvent so they get numeric ids (required by detectAtoms).
    // Both share sessionId="s1" so they form one atom under the claude gap rule.
    const e1: Event = {
      ts: BASE_TS,
      source: "claude",
      type: "user_said",
      active: true,
      payload: { sessionId: "s1", text: "hi", uuid: "u1" },
      subjects: [],
    };
    const e2: Event = {
      ts: BASE_TS + 60,
      source: "claude",
      type: "agent_said",
      active: false,
      payload: { sessionId: "s1", text: "hello", uuid: "u2" },
      subjects: [],
    };

    // insertEvent assigns the DB id and cascades dirty legos.
    const r1 = insertEvent(db, e1);
    const r2 = insertEvent(db, e2);
    expect(r1.inserted).toBe(true);
    expect(r2.inserted).toBe(true);

    // Re-hydrate with ids so closedAtoms() and the idSet filter work correctly.
    const events: Event[] = [
      { ...e1, id: r1.id },
      { ...e2, id: r2.id },
    ];

    // Stub narrate for higher grains (tick/session/day/week). Budgets are 0
    // so this will never actually be called — included for correctness.
    const stubNarrate = async () => ({
      summary: "stub",
      content: "stub",
      ok: true,
      raw: "",
      elapsedMs: 0,
    });

    // until = BASE_TS + 4000 > BASE_TS + 60 + 900 (claude gapSec).
    // When now reaches until, the atom's inactivity window has elapsed
    // (closedAtoms returns it) and replay() narrates it.
    const result = await replay(db, {
      events,
      until: BASE_TS + 4000,
      fromDb: true,
      narrate: stubNarrate,
      narrateAtomOverride: stubCallOllamaForAtom,
      maxAtomNarrations: 5,
      maxSessionRollups: 0,
      maxDayNarrations: 0,
      maxWeekNarrations: 0,
      log: noop,
    });

    // Atom narration count must be positive.
    expect(result.atoms_narrated).toBeGreaterThan(0);

    // The lego must be persisted with the correct grain and terminal state.
    const row = db
      .query(`SELECT grain, state FROM legos WHERE grain = 'atom'`)
      .get() as { grain: string; state: string } | undefined;
    expect(row).not.toBeNull();
    expect(row!.grain).toBe("atom");
    expect(row!.state).toBe("done");
  });
});
