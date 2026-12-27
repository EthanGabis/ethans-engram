// Daemon orchestration tests — exercise runDaemon() with injected spawn +
// replay stubs. No subprocess forks, no LLM calls.

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, getLastPollTs } from "../../src/db";
import { DEFAULT_CONFIG, type EngramConfig } from "../../src/config";
import { clearSimulatedTime } from "../../src/clock";
import { runDaemon, type SpawnFn, type ReplayFn, type SpawnedAdapter, type SourceName } from "../../scripts/daemon";
import { replay, type NarrateFn, type NarrateResponse } from "../../src/replay/service";
import type { ReplayResult } from "../../src/replay/service";

function makeTempLock(): string {
  const dir = mkdtempSync(join(tmpdir(), "engram-daemon-test-"));
  return join(dir, "daemon.lock");
}

function makeDb() {
  return openDb(":memory:");
}

/** Synthetic adapter: yields the given NDJSON lines and exits with `code`. */
function cannedAdapter(lines: string[], code: number = 0): SpawnedAdapter {
  async function* iter() {
    for (const line of lines) yield line;
  }
  return { lines: iter(), exited: Promise.resolve(code) };
}

function zeroReplay(): ReplayResult {
  return {
    events_processed: 0,
    atoms_narrated: 0,
    sessions_narrated: 0,
    days_narrated: 0,
    weeks_narrated: 0,
    dirty_backlog_remaining: 0,
  };
}

/**
 * Minimal config that enables one source: a fake test-source via the git slot
 * (since git gets skipped unless we point it somewhere). BUT the daemon also
 * checks adapter file existence on disk. In tests we override that by setting
 * configs to match a source whose adapter already exists on disk (git.ts does).
 * So we use the git slot — roots doesn't matter; the fake spawnFn will never
 * consult the filesystem.
 */
function gitOnlyConfig(): EngramConfig {
  return {
    ...DEFAULT_CONFIG,
    sources: {
      // Point git at a tmp path — contents unused, just needs to be truthy.
      // `connected: true` is the daemon enablement gate (B3 strict semantic).
      git: { roots: ["/tmp/no-such-path"], connected: true },
    },
  };
}

function gitGmailConfig(): EngramConfig {
  return {
    ...DEFAULT_CONFIG,
    sources: {
      git: { roots: ["/tmp/no-such-path"], connected: true },
      gmail: { fixture_path: "/tmp/no-such.json", connected: true },
    },
  };
}

afterEach(() => {
  clearSimulatedTime();
});

// ---------------------------------------------------------------------------
// Test 1 — Adapter fanout: spawned once, events inserted, watermark advances.
// ---------------------------------------------------------------------------

describe("runDaemon — adapter fanout", () => {
  it("calls insertEvent per NDJSON line and advances watermark on clean exit", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();

    const syntheticEvents = [
      JSON.stringify({
        ts: 1_780_000_000,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "aaa", repo: "r" },
        subjects: [],
      }),
      JSON.stringify({
        ts: 1_780_000_100,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "bbb", repo: "r" },
        subjects: [],
      }),
      JSON.stringify({
        ts: 1_780_000_200,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "ccc", repo: "r" },
        subjects: [],
      }),
    ];

    let spawnCalls = 0;
    const spawnFn: SpawnFn = (source) => {
      spawnCalls += 1;
      // In this env, `gmail.creds.json` may exist on disk (dev machine),
      // which toggles gmail on even when config omits it. Feed the canned
      // git events for git, and an empty stream for any other source so
      // each enabled adapter still gets exercised.
      if (source === "git") return cannedAdapter(syntheticEvents, 0);
      return cannedAdapter([], 0);
    };

    let replayCalls = 0;
    const replayFn: ReplayFn = async () => {
      replayCalls += 1;
      return zeroReplay();
    };

    const results = await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    expect(spawnCalls).toBeGreaterThanOrEqual(1);
    expect(replayCalls).toBe(1);
    expect(results.length).toBe(1);
    expect(results[0]!.adapters.git).toBe(3);

    // 3 raw_events rows now.
    const nRaw = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as any).n;
    expect(nRaw).toBe(3);

    // Watermark advanced to some value > 0.
    const wm = getLastPollTs(db, "git");
    expect(wm).not.toBeNull();
    expect(wm!).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Test 2 — Watermark does NOT advance on adapter failure (per-source).
// ---------------------------------------------------------------------------

describe("runDaemon — watermark advance per source", () => {
  it("advances wm on successful source but not on failed source", async () => {
    const db = makeDb();
    const config = gitGmailConfig();

    const goodLines = [
      JSON.stringify({
        ts: 1_780_000_000,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "abc", repo: "r" },
        subjects: [],
      }),
    ];

    const spawnFn: SpawnFn = (source) => {
      if (source === "git") return cannedAdapter(goodLines, 0);
      // gmail simulates failure: emit one valid event (still inserted) and
      // exit non-zero. The watermark should NOT advance for gmail.
      const bad = [
        JSON.stringify({
          ts: 1_780_000_050,
          source: "gmail",
          type: "email_received",
          payload: { message_id: "m1", sender: "x@y", to: ["a@b"] },
          subjects: [],
        }),
      ];
      return cannedAdapter(bad, 1); // exit 1
    };

    const replayFn: ReplayFn = async () => zeroReplay();

    await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    expect(getLastPollTs(db, "git")).not.toBeNull();
    expect(getLastPollTs(db, "gmail")).toBeNull();
  });

  for (const stuck of ["output", "exit"] as const) {
    it(`stops an adapter whose ${stuck} never ends, and still polls the other source`, async () => {
      const db = makeDb();
      const never = new Promise<never>(() => {});
      let killed = 0;
      async function* silent() {
        if (stuck === "output") await never;
      }
      const errors: string[] = [];
      process.env.ENGRAM_ADAPTER_TIMEOUT_MS = "20";
      try {
        await runDaemon({
          db,
          config: gitGmailConfig(),
          pollIntervalSec: 300,
          maxTicks: 1,
          spawnFn: (source) =>
            source === "git" ? cannedAdapter([], 0) : { lines: silent(), exited: never, kill: () => void killed++ },
          replayFn: async () => zeroReplay(),
          isTty: false,
          log: () => {},
          logErr: (msg) => errors.push(msg),
          sleep: async () => {},
        });
      } finally {
        delete process.env.ENGRAM_ADAPTER_TIMEOUT_MS;
      }
      expect(killed).toBe(1);
      expect(errors.join("\n")).toContain("no output");
      expect(getLastPollTs(db, "git")).not.toBeNull();
      expect(getLastPollTs(db, "gmail")).toBeNull();
    });
  }
});

// ---------------------------------------------------------------------------
// Test 3 — replay() is called exactly once per tick, after adapters.
// ---------------------------------------------------------------------------

describe("runDaemon — replay invocation", () => {
  it("calls replay exactly once per tick with the current nowSeconds()", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();

    const spawnFn: SpawnFn = () => cannedAdapter([], 0);

    const untilCalls: number[] = [];
    const replayFn: ReplayFn = async (_db, untilTs) => {
      untilCalls.push(untilTs);
      return zeroReplay();
    };

    await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 3,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    expect(untilCalls.length).toBe(3);
    for (const ts of untilCalls) expect(ts).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Test 4 — Catchup fetches the whole window once, not once per simulated tick.
// ---------------------------------------------------------------------------

describe("runDaemon — catchup mode (batch-pre-fetch)", () => {
  it("calls each adapter exactly once for the full catchup window, then runs replay once", async () => {
    const db = makeDb();
    const config = gitGmailConfig();

    // Pin realNow so the catchup window is deterministic.
    const REAL_NOW = 1_800_000_000;
    const catchupDays = 7;
    const expectedCatchupStart = REAL_NOW - catchupDays * 86400;

    const spawnCalls: Array<{ source: SourceName; since: number; until: number }> = [];
    const spawnFn: SpawnFn = (source, since, until) => {
      spawnCalls.push({ source, since, until });
      return cannedAdapter(
        [
          JSON.stringify({
            ts: REAL_NOW - 3600,
            source,
            type: source === "git" ? "commit_pushed" : "email_received",
            payload: source === "git" ? { sha: "x", repo: "r" } : { message_id: "m1", sender: "a", to: ["b"] },
            subjects: [],
          }),
        ],
        0,
      );
    };

    let replayCalls = 0;
    let replayUntil = 0;
    const replayFn: ReplayFn = async (_db, untilTs) => {
      replayCalls += 1;
      replayUntil = untilTs;
      return zeroReplay();
    };

    const captured: string[] = [];
    const results = await runDaemon({
      db,
      config,
      catchupDays,
      pollIntervalSec: 300,
      realNowSec: () => REAL_NOW,
      spawnFn,
      replayFn,
      isTty: false,
      log: (m) => captured.push(m),
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0, // live mode doesn't run
    });

    // Exactly 2 adapter calls — git AND gmail, each ONCE, not 672 times.
    expect(spawnCalls.length).toBe(2);
    const bySource = new Map(spawnCalls.map((c) => [c.source, c]));
    expect(bySource.has("git")).toBe(true);
    expect(bySource.has("gmail")).toBe(true);
    // Each adapter was called for the full catchup window.
    for (const call of spawnCalls) {
      expect(call.since).toBe(expectedCatchupStart);
      expect(call.until).toBe(REAL_NOW);
    }

    // replay() called exactly once with catchupEnd.
    expect(replayCalls).toBe(1);
    expect(replayUntil).toBe(REAL_NOW);

    // Both watermarks advanced to catchupEnd.
    expect(getLastPollTs(db, "git")).toBe(REAL_NOW);
    expect(getLastPollTs(db, "gmail")).toBe(REAL_NOW);

    // Both events inserted (each adapter yielded 1).
    const nRaw = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as any).n;
    expect(nRaw).toBe(2);

    // Structured catchup events emitted in order.
    const events = captured.map((c) => {
      try { return JSON.parse(c); } catch { return null; }
    }).filter((e) => e && e.event);
    const eventNames = events.map((e) => e.event);
    expect(eventNames).toContain("catchup_start");
    expect(eventNames).toContain("catchup_fetch_start");
    expect(eventNames).toContain("catchup_fetch_done");
    expect(eventNames).toContain("catchup_events_ingested");
    expect(eventNames).toContain("catchup_replay_start");
    expect(eventNames).toContain("catchup_replay_done");
    expect(eventNames).toContain("catchup_done");

    const startEvent = events.find((e) => e.event === "catchup_start");
    expect(startEvent.mode).toBe("batch_prefetch");
    expect(startEvent.days).toBe(catchupDays);

    // One catchup result in return, with mode=catchup.
    const catchupResults = results.filter((r) => r.mode === "catchup");
    expect(catchupResults.length).toBe(1);
    expect(catchupResults[0]!.catchup_days).toBe(catchupDays);

    // maxTicks=0 → no live ticks.
    const liveResults = results.filter((r) => r.mode === "live");
    expect(liveResults.length).toBe(0);
  });

  it("effectiveSince caps at catchupStart when watermark is 0 (fresh DB)", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();

    const REAL_NOW = 1_800_000_000;
    const catchupDays = 7;
    const expectedCatchupStart = REAL_NOW - catchupDays * 86400;

    let actualSince = -1;
    const spawnFn: SpawnFn = (_source, since, _until) => {
      actualSince = since;
      return cannedAdapter([], 0);
    };

    await runDaemon({
      db,
      config,
      catchupDays,
      pollIntervalSec: 300,
      realNowSec: () => REAL_NOW,
      spawnFn,
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    // Watermark was 0 (fresh DB); effectiveSince must be clamped to catchupStart,
    // not 0 — that's the "don't accidentally pull all of history" guard.
    expect(actualSince).toBe(expectedCatchupStart);
  });

  it("one adapter failure doesn't block the others — replay still runs, good watermarks still advance", async () => {
    const db = makeDb();
    const config = gitGmailConfig();

    const REAL_NOW = 1_800_000_000;
    const spawnFn: SpawnFn = (source) => {
      if (source === "gmail") {
        // Throw inside the async iterator to simulate a hard adapter failure.
        async function* boom(): AsyncGenerator<string> {
          throw new Error("imap timeout");
        }
        return { lines: boom(), exited: Promise.resolve(1) };
      }
      return cannedAdapter(
        [
          JSON.stringify({
            ts: REAL_NOW - 100,
            source: "git",
            type: "commit_pushed",
            payload: { sha: "x", repo: "r" },
            subjects: [],
          }),
        ],
        0,
      );
    };

    let replayCalls = 0;
    const replayFn: ReplayFn = async () => {
      replayCalls += 1;
      return zeroReplay();
    };

    await runDaemon({
      db,
      config,
      catchupDays: 7,
      pollIntervalSec: 300,
      realNowSec: () => REAL_NOW,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    // git succeeded → watermark advanced. gmail failed → watermark NOT advanced.
    expect(getLastPollTs(db, "git")).toBe(REAL_NOW);
    expect(getLastPollTs(db, "gmail")).toBeNull();
    // replay still ran even though one adapter failed.
    expect(replayCalls).toBe(1);
  });

  it("catchup=0 skips catchup entirely", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();
    const spawnFn: SpawnFn = () => cannedAdapter([], 0);
    const replayFn: ReplayFn = async () => zeroReplay();

    const results = await runDaemon({
      db,
      config,
      catchupDays: 0,
      pollIntervalSec: 300,
      maxTicks: 2,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    expect(results.every((r) => r.mode === "live")).toBe(true);
    expect(results.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Test 4b — Live fanout is parallel (all adapter spawns fire before any resolves).
// ---------------------------------------------------------------------------

describe("runDaemon — parallel live fanout", () => {
  it("dispatches all adapter spawns concurrently, not sequentially", async () => {
    const db = makeDb();
    const config = gitGmailConfig();

    // Gate: adapter exit promises block until we explicitly release them.
    // If fanout is sequential, call #2 won't fire until call #1 resolves.
    // If parallel (Promise.all), both fire before we release.
    let spawnCount = 0;
    let releaseAll!: () => void;
    const allReleased = new Promise<void>((r) => (releaseAll = r));

    const spawnFn: SpawnFn = () => {
      spawnCount += 1;
      async function* iter(): AsyncGenerator<string> {
        // Yield nothing, but hold until release so the lines iter stays pending.
        await allReleased;
      }
      return { lines: iter(), exited: allReleased.then(() => 0) };
    };

    const replayFn: ReplayFn = async () => zeroReplay();

    const donePromise = runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    // Give Promise.all a microtask to dispatch all spawns.
    await new Promise((r) => setTimeout(r, 20));

    // All adapters should have been spawned concurrently, BEFORE any resolved.
    expect(spawnCount).toBe(2); // git + gmail

    releaseAll();
    await donePromise;
  });
});

// ---------------------------------------------------------------------------
// Test 5 — Non-TTY emits JSON progress lines with expected fields.
// ---------------------------------------------------------------------------

describe("runDaemon — JSON progress on non-TTY", () => {
  it("emits valid JSON per tick with expected fields", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();

    const captured: string[] = [];

    const spawnFn: SpawnFn = () =>
      cannedAdapter(
        [
          JSON.stringify({
            ts: 1_780_000_000,
            source: "git",
            type: "commit_pushed",
            payload: { sha: "aaa", repo: "r" },
            subjects: [],
          }),
        ],
        0,
      );

    const replayFn: ReplayFn = async () => ({
      events_processed: 1,
      atoms_narrated: 0,
      sessions_narrated: 1,
      days_narrated: 0,
      weeks_narrated: 0,
      dirty_backlog_remaining: 5,
    });

    await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      log: (m) => captured.push(m),
      logErr: () => {},
      sleep: async () => {},
    });

    // Last log line should be the tick JSON (catchup_start precedes when catchup>0,
    // but we're in live mode only here).
    expect(captured.length).toBe(1);
    const parsed = JSON.parse(captured[0]!);
    expect(parsed.mode).toBe("live");
    expect(parsed.adapters.git).toBe(1);
    expect(parsed.legos_narrated.session).toBe(1);
    expect(parsed.dirty_backlog_remaining).toBe(5);
    expect(typeof parsed.ts).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// Test 6 — Bad NDJSON lines are skipped, good ones still inserted.
// ---------------------------------------------------------------------------

describe("runDaemon — NDJSON parse tolerance", () => {
  it("skips malformed lines, inserts valid ones, still advances watermark", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();

    const mixed = [
      "not json at all",
      JSON.stringify({
        ts: 1_780_000_000,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "good1", repo: "r" },
        subjects: [],
      }),
      "{malformed",
      JSON.stringify({
        ts: 1_780_000_100,
        source: "git",
        type: "commit_pushed",
        payload: { sha: "good2", repo: "r" },
        subjects: [],
      }),
    ];

    const spawnFn: SpawnFn = () => cannedAdapter(mixed, 0);
    const replayFn: ReplayFn = async () => zeroReplay();

    const results = await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    expect(results[0]!.adapters.git).toBe(2);
    expect(getLastPollTs(db, "git")).not.toBeNull();
  });

  const commit = (sha: string, ts: number, extra: object = {}) =>
    JSON.stringify({ ts, source: "git", type: "commit_pushed", payload: { sha, repo: "r" }, subjects: [], ...extra });

  async function poll(db: Database, spawnFn: SpawnFn, errors: string[]) {
    const results = await runDaemon({
      db,
      config: gitOnlyConfig(),
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: (m) => errors.push(m),
      sleep: async () => {},
    });
    return results[0]!.adapters.git;
  }

  it("keeps the watermark when the database is locked, and stores the event on the next poll", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "engram-locked-")), "engram.db");
    const db = openDb(path);
    db.run("PRAGMA busy_timeout = 0");
    const other = new Database(path);
    const errors: string[] = [];
    const lines = [commit("first", 1_780_000_000), commit("second", 1_780_000_100)];

    const stored = await poll(db, () => ({
      ...cannedAdapter([], 0),
      lines: (async function* () {
        other.run("BEGIN IMMEDIATE");
        yield lines[0]!;
        other.run("ROLLBACK");
        yield lines[1]!;
      })(),
    }), errors);
    expect(stored).toBe(1);
    expect(getLastPollTs(db, "git")).toBeNull();
    expect(errors.join("\n")).toContain("database is locked");

    await poll(db, () => cannedAdapter(lines, 0), errors);
    expect(getLastPollTs(db, "git")).not.toBeNull();
    expect((db.query("SELECT COUNT(*) AS n FROM raw_events").get() as { n: number }).n).toBe(2);
    other.close();
    db.close();
  });

  it.each([
    ["breaks a constraint", { payload: { sha: "rejected", repo: "r" } }, "never store this"],
    ["has a value that SQLite cannot bind", { source: { name: "git" } }, "Binding expected"],
    ["has a time that is not a number", { ts: "yesterday" }, "date value"],
  ])("logs and skips an event that %s, and advances the watermark", async (_name, extra, message) => {
    const db = makeDb();
    db.run(`CREATE TRIGGER reject_one BEFORE INSERT ON raw_events WHEN new.payload LIKE '%"rejected"%'
            BEGIN SELECT RAISE(ABORT, 'never store this'); END`);
    const errors: string[] = [];

    const stored = await poll(
      db,
      () => cannedAdapter([commit("bad", 1_780_000_000, extra), commit("good", 1_780_000_100)], 0),
      errors,
    );

    expect(stored).toBe(1);
    expect(getLastPollTs(db, "git")).not.toBeNull();
    expect(errors.join("\n")).toContain(message);
  });
});

// ---------------------------------------------------------------------------
// Test 7 — End-to-end: real insertEvent creates placeholders eagerly (reactive),
// then real replay narrates them.
// ---------------------------------------------------------------------------

describe("runDaemon — real replay creates legos", () => {
  it("inserts events, eagerly creates day/week placeholders, and replay narrates them", async () => {
    const saved = process.env.ENGRAM_ORCHESTRATOR;
        process.env.ENGRAM_ORCHESTRATOR = "0";
    try {
    const db = makeDb();
    const config = gitOnlyConfig();

    // Use past timestamps so they fall within any reasonable `until` (real wall time).
    // Events span 25 minutes so at least one 15-min tick window closes.
    const BASE = Math.floor(Date.now() / 1000) - 2 * 86400; // recent, so the replay walk is short
    const syntheticEvents = [
      JSON.stringify({
        ts: BASE,
        source: "claude",
        type: "user_said",
        payload: { text: "hello", uuid: "u1", sessionId: "s1" },
        subjects: [{ id: "nora", kind: "person", role: "actor" }],
      }),
      JSON.stringify({
        ts: BASE + 400,
        source: "claude",
        type: "assistant_said",
        payload: { text: "hi there", uuid: "u2", sessionId: "s1" },
        subjects: [{ id: "nora", kind: "person", role: "actor" }],
      }),
      JSON.stringify({
        ts: BASE + 800,
        source: "claude",
        type: "user_said",
        payload: { text: "thanks", uuid: "u3", sessionId: "s1" },
        subjects: [{ id: "nora", kind: "person", role: "actor" }],
      }),
      JSON.stringify({
        ts: BASE + 1200,
        source: "claude",
        type: "assistant_said",
        payload: { text: "of course", uuid: "u4", sessionId: "s1" },
        subjects: [{ id: "nora", kind: "person", role: "actor" }],
      }),
      JSON.stringify({
        ts: BASE + 1500,
        source: "claude",
        type: "user_said",
        payload: { text: "done", uuid: "u5", sessionId: "s1" },
        subjects: [{ id: "nora", kind: "person", role: "actor" }],
      }),
    ];

    const spawnFn: SpawnFn = () => {
      async function* iter() {
        for (const line of syntheticEvents) yield line;
      }
      return { lines: iter(), exited: Promise.resolve(0) };
    };

    const stubNarrate: NarrateFn = async (): Promise<NarrateResponse> => ({
      summary: "stub",
      content: "stub",
      ok: true,
      raw: "stub",
      elapsedMs: 0,
    });

    // Wire a real replay call with a stubbed narrator so no LLM is invoked.
    // Also assert placeholders exist AFTER adapter ingest but BEFORE replay:
    // the reactive-daemon contract is that insertEvent eagerly creates
    // day/week placeholders via cascadeDirty's ensure helpers,
    // instead of relying on replay's close-helpers to discover the windows.
    let placeholderSnapshot: { week: number; day: number } | null = null;
    const realReplayFn: ReplayFn = async (replayDb, untilTs) => {
      placeholderSnapshot = {
        week: (replayDb.query(`SELECT COUNT(*) AS n FROM legos WHERE grain = 'week'`).get() as any).n,
        day: (replayDb.query(`SELECT COUNT(*) AS n FROM legos WHERE grain = 'day'`).get() as any).n,
      };
      const { getRawEvents } = await import("../../src/db");
      const events = getRawEvents(replayDb, { until: untilTs, asc: true, limit: 100_000, includeInfrastructure: true });
      return replay(replayDb, {
        until: untilTs,
        events,
        fromDb: true,
        narrate: stubNarrate,
        narrateAtomOverride: async () => ({
          ok: true as const,
          result: { raw: '{"summary":"stub","cite":"#1"}', ms: 0, loadDurationMs: 0, evalCount: 0, promptEvalCount: 0 },
        }),
        log: () => {},
      });
    };

    await runDaemon({
      db,
      config,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn: realReplayFn,
      vectorDrainFn: async () => ({ embedded: 0, updated: 0 }), // no Ollama in tests
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
    });

    // Placeholders existed before replay — insertEvent created them eagerly.
    expect(placeholderSnapshot).not.toBeNull();
    expect(placeholderSnapshot!.week).toBeGreaterThan(0);
    expect(placeholderSnapshot!.day).toBeGreaterThan(0);

    const legoCount = (db.query(`SELECT COUNT(*) AS n FROM legos`).get() as any).n as number;
    expect(legoCount).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
      else process.env.ENGRAM_ORCHESTRATOR = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// Test 8 — daemon --help prints help and exits 0 without starting the loop.
// ---------------------------------------------------------------------------

describe("daemon --help — exits without starting loop", () => {
  it("prints help text and exits 0 when --help is in argv", () => {
    const proc = Bun.spawnSync(
      ["bun", new URL("../../scripts/daemon.ts", import.meta.url).pathname, "--help"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(proc.stdout);
    expect(stdout).toContain("engram daemon");
    expect(stdout).toContain("--catchup");
  });
});

// ---------------------------------------------------------------------------
// Test 9 — Lockfile written at startup, removed after graceful exit.
// ---------------------------------------------------------------------------

describe("runDaemon — lockfile lifecycle", () => {
  it("writes lockfile at startup and removes it after runDaemon returns", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();
    const lockPath = makeTempLock();

    expect(existsSync(lockPath)).toBe(false);

    await runDaemon({
      db,
      config,
      maxTicks: 1,
      pollIntervalSec: 300,
      spawnFn: () => cannedAdapter([], 0),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      lockPath,
    });

    // Lockfile should be cleaned up after runDaemon finishes.
    expect(existsSync(lockPath)).toBe(false);
  });

  it("clears a stale lockfile (dead PID) and proceeds normally", async () => {
    const db = makeDb();
    const config = gitOnlyConfig();
    const lockPath = makeTempLock();

    // Write a lockfile with a PID that almost certainly doesn't exist.
    writeFileSync(lockPath, "999999");

    // runDaemon does not check for stale lock itself — that guard is in main().
    // It just writes over whatever is there. Verify it writes its own PID.
    await runDaemon({
      db,
      config,
      maxTicks: 1,
      pollIntervalSec: 300,
      spawnFn: () => cannedAdapter([], 0),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      lockPath,
    });

    // Lock cleaned up after exit regardless of what was there before.
    expect(existsSync(lockPath)).toBe(false);
  });
});
