// backlog-warn.test.ts — stuck-dirty-backlog observability check.
//
// The dirty-only replay path is at-least-once: a lego that fails to narrate
// (silent Ollama timeout, JSON-parse error on the LLM reply, etc) stays
// 'dirty' and gets re-attempted next cycle. Without an external signal,
// such a loop would burn LLM calls indefinitely and nobody would know.
//
// emitProgress detects this: if dirty_backlog_remaining > 0 for 3 consecutive
// ticks, it emits ONE WARN line. Further >0 ticks stay quiet (no log-spam).
// A tick with backlog=0 resets the counter; the next >0 streak starts fresh.
//
// These tests drive emitProgress directly with synthetic TickResult objects
// — no daemon loop, no adapters, no DB, no LLM.

import { describe, it, expect, beforeEach } from "bun:test";
import { _emitProgressForTest as emitProgress, _resetStuckBacklogCount, type TickResult } from "../../scripts/daemon";

function makeTick(backlog: number): TickResult {
  return {
    ts: 1_780_000_000,
    mode: "live",
    adapters: {},
    legos_narrated: { session: 0, day: 0, week: 0 },
    dirty_backlog_remaining: backlog,
  };
}

beforeEach(() => {
  _resetStuckBacklogCount();
});

// ---------------------------------------------------------------------------
// Test: backlog > 0 for 3 consecutive ticks triggers exactly one WARN
// ---------------------------------------------------------------------------

describe("backlog stuck-detector", () => {
  it("emits WARN on the 3rd consecutive tick with backlog > 0", () => {
    const warns: string[] = [];
    const log = () => {};
    const logErr = (m: string) => warns.push(m);

    // Feed three consecutive ticks with backlog > 0.
    emitProgress(makeTick(5), false, log, logErr);
    expect(warns.length).toBe(0); // 1st — silent

    emitProgress(makeTick(5), false, log, logErr);
    expect(warns.length).toBe(0); // 2nd — still silent

    emitProgress(makeTick(5), false, log, logErr);
    expect(warns.length).toBe(1); // 3rd — WARN fires
    expect(warns[0]).toMatch(/backlog stuck/);
    expect(warns[0]).toMatch(/5 dirty legos/);
    expect(warns[0]).toMatch(/3 cycles/);
  });

  it("does not re-emit on 4th, 5th, ... consecutive ticks (sentinel)", () => {
    const warns: string[] = [];
    const log = () => {};
    const logErr = (m: string) => warns.push(m);

    // Drive 5 consecutive ticks with backlog > 0.
    for (let i = 0; i < 5; i++) emitProgress(makeTick(7), false, log, logErr);

    // Exactly ONE WARN, emitted at the 3rd cycle. No spam on 4+.
    expect(warns.length).toBe(1);
  });

  it("resets the counter when backlog drains to 0; a new streak starts fresh", () => {
    const warns: string[] = [];
    const log = () => {};
    const logErr = (m: string) => warns.push(m);

    // First streak: 3 consecutive >0 ticks → WARN.
    emitProgress(makeTick(5), false, log, logErr);
    emitProgress(makeTick(5), false, log, logErr);
    emitProgress(makeTick(5), false, log, logErr);
    expect(warns.length).toBe(1);

    // Drain — backlog reaches 0. Counter resets.
    emitProgress(makeTick(0), false, log, logErr);
    expect(warns.length).toBe(1); // no new warn

    // New streak starts; needs another 3 consecutive ticks.
    emitProgress(makeTick(9), false, log, logErr);
    emitProgress(makeTick(9), false, log, logErr);
    expect(warns.length).toBe(1); // still just 1

    emitProgress(makeTick(9), false, log, logErr);
    expect(warns.length).toBe(2); // new WARN on the 3rd of the new streak
    expect(warns[1]).toMatch(/9 dirty legos/);
  });

  it("does not warn if backlog goes to 0 before the 3rd consecutive tick", () => {
    const warns: string[] = [];
    const log = () => {};
    const logErr = (m: string) => warns.push(m);

    emitProgress(makeTick(3), false, log, logErr);
    emitProgress(makeTick(3), false, log, logErr);
    emitProgress(makeTick(0), false, log, logErr); // drain before WARN
    emitProgress(makeTick(3), false, log, logErr);
    emitProgress(makeTick(3), false, log, logErr);

    expect(warns.length).toBe(0);
  });
});
