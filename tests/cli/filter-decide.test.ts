// runFilterDecide tests — write rule on `yes` (with retroactive dirty), write
// dismissal on `no`. Round-trips through config under withConfigLock.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent, markLegoDirty, upsertLego } from "../../src/db";
import { runFilterDecide } from "../../src/cli/commands/filter-decide";
import type { NarrateFn } from "../../src/replay/service";
import { dateStrOf, tsAtLocalMidnight } from "../../src/clock";
import { serializeCoord } from "../../src/orchestrator/coord";
import { loadConfig, resetConfigCache } from "../../src/config";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-decide-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache();
});

afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

// Use real-clock-relative timestamps so runFilterDecide's internal
// `Math.floor(Date.now() / 1000)` reference lines up with the seeded events.
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

function seedGmailNoise(db: any, sender: string, count: number = 5): void {
  for (let i = 0; i < count; i++) {
    insertEvent(db, {
      ts: NOW - 30 * DAY + i * DAY,
      source: "gmail",
      type: "email_received",
      payload: {
        sender,
        subject: `digest ${i}`,
        message_id: `m-${sender}-${i}`,
        to: ["me@x"],
      },
      subjects: [],
    });
  }
}

describe("runFilterDecide", () => {
  test("yes -> writes filter_rule, returns rulesAdded=1", async () => {
    const db = openDb(":memory:");
    seedGmailNoise(db, "news@x.com");
    const result = await runFilterDecide({
      source: "gmail",
      key: "news@x.com",
      decision: "yes",
      // cascade:false so this test doesn't hit ollama. The default behavior
      // (inline cascade) is exercised by the dedicated "default cascade"
      // test below using a deterministic mock narrator.
      cascade: false,
      _db: db,
    });
    expect(result.decision).toBe("yes");
    expect(result.rulesAdded).toBe(1);
    resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.filter_rules).toHaveLength(1);
    expect(cfg.filter_rules![0]!.match.value).toBe("news@x.com");
  });

  test("yes -> retroactivelyDirty matches events within lookback", async () => {
    const db = openDb(":memory:");
    // Drift gate: first message must be >=14 days old. Seed five events
    // spanning days 15..28 so both the drift gate and the
    // retroactivelyDirty lookback (default 30 days) include them.
    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        ts: NOW - (15 + i) * DAY,
        source: "gmail",
        type: "email_received",
        payload: { sender: "news2@x.com", subject: `m${i}`, message_id: `m2-${i}` },
        subjects: [],
      });
    }
    const result = await runFilterDecide({
      source: "gmail",
      key: "news2@x.com",
      decision: "yes",
      cascade: false, // see comment above re: ollama avoidance
      _db: db,
    });
    // 5 events seeded, all within the 30-day lookback window. The helper
    // counts events matched even when their tick legos don't exist in this
    // in-memory DB (markLegoDirty no-ops on missing rows but eventsMatched
    // still increments).
    expect(result.eventsMatched).toBe(5);
  });

  test("no -> writes dismissal, returns dismissalsAdded=1", async () => {
    const db = openDb(":memory:");
    seedGmailNoise(db, "stranger@x.com");
    const result = await runFilterDecide({
      source: "gmail",
      key: "stranger@x.com",
      decision: "no",
      _db: db,
    });
    expect(result.decision).toBe("no");
    expect(result.dismissalsAdded).toBe(1);
    resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.filter_dismissed).toBeDefined();
    expect(
      cfg.filter_dismissed!.some((d) => d.conversation_key === "stranger@x.com"),
    ).toBe(true);
  });

  test("--all yes -> writes one rule per current candidate", async () => {
    const db = openDb(":memory:");
    seedGmailNoise(db, "noise-a@x.com");
    seedGmailNoise(db, "noise-b@x.com");
    const result = await runFilterDecide({
      decision: "yes",
      all: true,
      cascade: false, // avoid ollama; rule-writing is what we're asserting
      _db: db,
    });
    expect(result.rulesAdded).toBeGreaterThanOrEqual(2);
    resetConfigCache();
    const cfg = loadConfig();
    const values = (cfg.filter_rules ?? []).map((r) => r.match.value);
    expect(values).toContain("noise-a@x.com");
    expect(values).toContain("noise-b@x.com");
  });

  test("yes is idempotent (re-running adds no duplicate rule)", async () => {
    const db = openDb(":memory:");
    seedGmailNoise(db, "twice@x.com");
    await runFilterDecide({
      source: "gmail",
      key: "twice@x.com",
      decision: "yes",
      cascade: false,
      _db: db,
    });
    // Re-running: drift query doesn't honor filter_rules itself (that's the
    // snapshot's job), so the candidate is still returned. But addFilterRules
    // dedupes by ruleKey under withConfigLock, so no duplicate lands.
    await runFilterDecide({
      source: "gmail",
      key: "twice@x.com",
      decision: "yes",
      cascade: false,
      _db: db,
    });
    resetConfigCache();
    expect(loadConfig().filter_rules).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Scoped inline cascade (Fix 2b in plan)
  //
  // When the user hides a sender, filter-decide marks affected ticks dirty AND
  // (by default) immediately re-narrates that chain. The cascade is SCOPED to
  // the affected ticks + their propagated parents — pre-existing dirty legos
  // from other processes (daemon, manual edits) must NOT be touched.
  //
  // These tests use a deterministic narrator (`_narrate`) so they never call
  // ollama. The mock counts calls and returns canned content, letting us
  // verify both behavior and that the cascade respects scope.
  // ---------------------------------------------------------------------------

  // Seed a single DAY lego in DB matching a freshly-inserted event. The day
  // must exist in the legos table for markLegoDirty to flip its state (it's a
  // no-op on missing rows) — without this the scope set would be empty and
  // the cascade would do nothing.
  function seedDayLegoForEvent(db: any, ts: number): string {
    const start = tsAtLocalMidnight(dateStrOf(ts));
    const coord = serializeCoord("day", start);
    upsertLego(db, {
      coord,
      grain: "day",
      start_ts: start,
      end_ts: start + 86400,
      state: "done", // start `done` so markLegoDirty flips it to `dirty`
      stats: {},
      subjects: [],
      timeline: "stale",
      content: "stale content",
      summary: "stale summary",
    });
    return coord;
  }

  function makeMockNarrate(): { narrate: NarrateFn; calls: Array<{ grain: string; coord: string }> } {
    const calls: Array<{ grain: string; coord: string }> = [];
    const narrate: NarrateFn = async (req) => {
      calls.push({ grain: req.grain, coord: req.coord });
      return {
        content: `mock content for ${req.coord}`,
        summary: `mock summary ${req.coord}`,
        ok: true,
        raw: "",
        elapsedMs: 1,
      };
    };
    return { narrate, calls };
  }

  test("--no-cascade (cascade:false) returns immediately without narrating", async () => {
    const db = openDb(":memory:");
    // Seed a sender + a corresponding tick lego so retroactive trigger
    // actually dirties something. cascade:false should then exit WITHOUT
    // calling the narrator at all.
    seedGmailNoise(db, "skip-cascade@x.com");
    const eventTs = NOW - 20 * DAY;
    insertEvent(db, {
      ts: eventTs,
      source: "gmail",
      type: "email_received",
      payload: { sender: "skip-cascade@x.com", subject: "extra", message_id: "skip-extra" },
      subjects: [],
    });
    seedDayLegoForEvent(db, eventTs);
    const { narrate, calls } = makeMockNarrate();
    const result = await runFilterDecide({
      source: "gmail",
      key: "skip-cascade@x.com",
      decision: "yes",
      cascade: false,
      _db: db,
      _narrate: narrate,
    });
    expect(result.decision).toBe("yes");
    expect(result.cascade).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("default cascade narrates affected ticks inline and populates cascade result", async () => {
    const db = openDb(":memory:");
    // Drift gate requires the first match to be >=14d old. Seed 5 events
    // 15..19 days back, then seed a tick lego for each one so the cascade
    // has real rows to dirty + narrate.
    const senderKey = "inline-cascade@x.com";
    const seededCoords: string[] = [];
    for (let i = 0; i < 5; i++) {
      const ts = NOW - (15 + i) * DAY;
      insertEvent(db, {
        ts,
        source: "gmail",
        type: "email_received",
        payload: { sender: senderKey, subject: `m${i}`, message_id: `ic-${i}` },
        subjects: [],
      });
      seededCoords.push(seedDayLegoForEvent(db, ts));
    }
    const { narrate, calls } = makeMockNarrate();
    const result = await runFilterDecide({
      source: "gmail",
      key: senderKey,
      decision: "yes",
      _db: db,
      _narrate: narrate, // default cascade:true via opts.cascade undefined
    });
    expect(result.decision).toBe("yes");
    expect(result.cascade).toBeDefined();
    // Mock narrator should have been called at least once per dirty day.
    // We don't assert exactly 5 because some seeded events may share the
    // same day; deduped via Set<string> in retroactive trigger.
    const dayCalls = calls.filter((c) => c.grain === "day");
    expect(dayCalls.length).toBeGreaterThan(0);
    // Every day narrated should be one we explicitly seeded — no unrelated
    // dirty legos can leak in here because we didn't seed any.
    for (const c of dayCalls) {
      expect(seededCoords).toContain(c.coord);
    }
    expect(result.cascade!.days_narrated).toBe(dayCalls.length);
  });

  test("scoped cascade does NOT touch unrelated dirty legos", async () => {
    const db = openDb(":memory:");
    // Tick A: events that MATCH the upcoming filter rule. Will be dirtied by
    // filter-decide's retroactive trigger and SHOULD be re-narrated.
    const senderKey = "scoped-match@x.com";
    const matchTs = NOW - 18 * DAY;
    insertEvent(db, {
      ts: matchTs,
      source: "gmail",
      type: "email_received",
      payload: { sender: senderKey, subject: "match-1", message_id: "scoped-match-1" },
      subjects: [],
    });
    // Seed 4 more matching events to satisfy the drift gate (>=5 within ~14d).
    for (let i = 0; i < 4; i++) {
      insertEvent(db, {
        ts: NOW - (19 + i) * DAY,
        source: "gmail",
        type: "email_received",
        payload: { sender: senderKey, subject: `match-${i + 2}`, message_id: `sm-${i}` },
        subjects: [],
      });
      seedDayLegoForEvent(db, NOW - (19 + i) * DAY);
    }
    const coordA = seedDayLegoForEvent(db, matchTs);

    // Tick B: a completely UNRELATED dirty tick. Different time bucket, no
    // events from senderKey, but marked dirty by some other process (test
    // simulates a daemon backlog or manual edit). The scoped cascade must
    // leave it alone — it stays dirty after filter-decide returns.
    const unrelatedTs = NOW - 5 * DAY;
    // Insert an event from a DIFFERENT sender so this tick definitely won't
    // match the filter rule.
    insertEvent(db, {
      ts: unrelatedTs,
      source: "gmail",
      type: "email_received",
      payload: { sender: "unrelated@x.com", subject: "leave-alone", message_id: "u-1" },
      subjects: [],
    });
    const coordB = seedDayLegoForEvent(db, unrelatedTs);
    markLegoDirty(db, coordB); // simulate "other process marked this dirty"

    const { narrate, calls } = makeMockNarrate();
    const result = await runFilterDecide({
      source: "gmail",
      key: senderKey,
      decision: "yes",
      _db: db,
      _narrate: narrate,
    });

    // The mock narrator should have been called for coordA (and its sibling
    // matching days) but NEVER for coordB.
    const narratedDayCoords = calls.filter((c) => c.grain === "day").map((c) => c.coord);
    expect(narratedDayCoords).toContain(coordA);
    expect(narratedDayCoords).not.toContain(coordB);

    // coordB should STILL be dirty in the DB — scoped cascade only touched
    // the affected chain.
    const coordBState = db
      .query<{ state: string }, [string]>("SELECT state FROM legos WHERE coord = ?")
      .get(coordB) as { state: string } | undefined;
    expect(coordBState?.state).toBe("dirty");

    // dirty_backlog_remaining in the result should be >= 1 (coordB still
    // dirty), proving the cascade didn't sweep it.
    expect(result.cascade).toBeDefined();
    expect(result.cascade!.dirty_backlog_remaining).toBeGreaterThanOrEqual(1);
  });

  test("unknown key -> exits 1 with stderr message", async () => {
    const db = openDb(":memory:");
    seedGmailNoise(db, "real@x.com");
    let exitCode: number | undefined;
    const origExit = process.exit.bind(process);
    (process as any).exit = (code: number) => {
      exitCode = code;
      throw new Error("exit");
    };
    let stderrMsg = "";
    const origStderr = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (msg: any) => {
      stderrMsg += msg;
      return true;
    };
    try {
      await runFilterDecide({
        source: "gmail",
        key: "ghost@x.com",
        decision: "yes",
        _db: db,
      });
    } catch {
      // expected
    } finally {
      (process as any).exit = origExit;
      (process.stderr as any).write = origStderr;
    }
    expect(exitCode).toBe(1);
    expect(stderrMsg).toContain("No flagged conversation matches");
  });
});
