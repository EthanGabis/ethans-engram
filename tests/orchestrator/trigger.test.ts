import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { setupTestDb } from "./test-helpers";
import {
  triggerOrchestrate,
  startIdleTimer,
  clearTriggers,
  setCatchupInProgress,
  _setTimingForTest,
  _stateForTest,
} from "../../src/orchestrator/trigger";
import { createPending } from "../../src/orchestrator/lego";
import { _resetTZForTest } from "../../src/clock";
import type { NarrateFn } from "../../src/orchestrator/drain";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

let db: Database;
let calls: number;
const trackingNarrate: NarrateFn = async ({ lego }) => {
  calls++;
  return { ok: true, content: `c-${lego.coord}`, summary: `s`, elapsedMs: 1 };
};
const stubOpts = {
  identityOverride: { primary: { email: "t@t", display_name: "T" }, aliases: [] },
  userContextOverride: "ctx",
};

beforeEach(() => {
  db = setupTestDb();
  calls = 0;
  // Use 50ms quiet, 200ms max-wait for fast tests
  _setTimingForTest({ quietMs: 50, maxWaitMs: 200 });
  clearTriggers();
});

afterEach(() => {
  clearTriggers();
  setCatchupInProgress(false);  // never leak the suppressed state into the next case
  _setTimingForTest({});  // reset to defaults
});

// Helper to wait
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("triggerOrchestrate — debounce", () => {
  it("fires orchestrate after quiet period (single event)", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    triggerOrchestrate(db, trackingNarrate, stubOpts);
    expect(_stateForTest().hasPendingTimer).toBe(true);

    await sleep(80);  // > quiet window (50ms)
    expect(calls).toBe(1);
    expect(_stateForTest().hasPendingTimer).toBe(false);
  });

  it("resets quiet timer on each new event (debounce semantics)", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    triggerOrchestrate(db, trackingNarrate, stubOpts);
    await sleep(30);  // partway through quiet window
    triggerOrchestrate(db, trackingNarrate, stubOpts);  // reset
    await sleep(30);  // still partway through fresh quiet window
    expect(calls).toBe(0);  // no fire yet

    await sleep(40);  // now well past 50ms from second trigger
    expect(calls).toBe(1);
  });

  it("max-wait fires even if quiet keeps resetting (continuous stream)", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    triggerOrchestrate(db, trackingNarrate, stubOpts);
    // Keep resetting quiet timer every 30ms so it never fires; max-wait is 200ms
    for (let i = 0; i < 5; i++) {
      await sleep(30);
      triggerOrchestrate(db, trackingNarrate, stubOpts);
    }
    // After ~150ms of constant resets, quiet hasn't fired. Wait for max-wait...
    await sleep(120);  // total elapsed > 200ms from first trigger
    expect(calls).toBe(1);
  });

  it("events arriving during active drain trigger another orchestrate after completion", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    let inFlightCalls = 0;
    const slowNarrate: NarrateFn = async () => {
      inFlightCalls++;
      if (inFlightCalls === 1) {
        // While drain is in flight, simulate a new event arriving
        triggerOrchestrate(db, slowNarrate, stubOpts);  // should set dirtyAfterDrain
        // Also mark a new dirty so the next drain has work
        createPending(db, { coord: "A-2", grain: "atom", start_ts: 1, end_ts: 1 });
        db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-2'`).run();
      }
      return { ok: true, content: "c", summary: "s", elapsedMs: 1 };
    };

    triggerOrchestrate(db, slowNarrate, stubOpts);
    await sleep(80);   // first drain starts + completes
    await sleep(80);   // second drain (triggered from dirtyAfterDrain) starts + completes
    expect(inFlightCalls).toBe(2);
  });
});

describe("clearTriggers", () => {
  it("cancels pending and max-wait timers", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    triggerOrchestrate(db, trackingNarrate, stubOpts);
    expect(_stateForTest().hasPendingTimer).toBe(true);
    expect(_stateForTest().hasMaxWaitTimer).toBe(true);

    clearTriggers();
    expect(_stateForTest().hasPendingTimer).toBe(false);
    expect(_stateForTest().hasMaxWaitTimer).toBe(false);

    await sleep(80);
    expect(calls).toBe(0);  // orchestrate never fired
  });
});

describe("startIdleTimer", () => {
  it("calls closeReadyWindows on each interval", async () => {
    // Pending atom that will close at asOf=Date.now()/1000+1
    const startTs = Math.floor(Date.now() / 1000) - 1000;
    createPending(db, { coord: "A-1", grain: "atom", start_ts: startTs, end_ts: startTs, gap_sec: 1 });

    startIdleTimer(db, trackingNarrate, stubOpts, 30);  // fire every 30ms
    await sleep(150);  // ~5 ticks
    // After the first tick, A-1 should have closed and orchestrate fired
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it("does NOT trigger orchestrate if no windows close", async () => {
    // No legos at all — closeReadyWindows returns empty
    startIdleTimer(db, trackingNarrate, stubOpts, 30);
    await sleep(100);
    expect(calls).toBe(0);
  });
});

describe("setCatchupInProgress — suppress live drain during catchup (FIX-A)", () => {
  it("does not arm a drain while catchup is in progress, resumes after", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    setCatchupInProgress(true);
    triggerOrchestrate(db, trackingNarrate, stubOpts);
    expect(_stateForTest().hasPendingTimer).toBe(false);  // no timer even armed
    await sleep(80);  // > quiet window
    expect(calls).toBe(0);  // drain never fired during catchup

    setCatchupInProgress(false);  // catchup done (mirrors runDaemon's finally)
    triggerOrchestrate(db, trackingNarrate, stubOpts);
    await sleep(80);
    expect(calls).toBe(1);  // fires normally again
  });

  it("suppresses a timer that was already armed BEFORE catchup started", async () => {
    createPending(db, { coord: "A-1", grain: "atom", start_ts: 0, end_ts: 0 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE coord='A-1'`).run();

    triggerOrchestrate(db, trackingNarrate, stubOpts);  // arm the timer first
    expect(_stateForTest().hasPendingTimer).toBe(true);
    setCatchupInProgress(true);  // catchup begins with a timer already pending
    await sleep(80);  // the pre-armed timer fires fireOrchestrate...
    expect(calls).toBe(0);  // ...but the fireOrchestrate guard no-ops it (airtight)

    setCatchupInProgress(false);
  });
});
