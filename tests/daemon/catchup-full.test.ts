// `--full` catchup: narrates a window again from the start.
//
// No subprocess and no model: runDaemon() gets stubs for spawnFn, catchupReplayFn and replayFn. The
// databases are files, because the snapshot needs a file to copy.
//
//   (a) full=true ignores the watermark; full=false starts at max(watermark, catchupStart)
//   (b) full=true deletes the legos of the window, keeps raw_events, and takes a snapshot
//   (c) orchestratorEnabled() is false only for "0"
//   (d) a day-partitioned drain logs `[drain] day-partitioned: N days`
//   (e) events that are already stored get their atom and day placeholders back

import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { mkdtempSync, readdirSync, chmodSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";

import { openDb, setLastPollTs, insertEvent, getState } from "../../src/db";
import { DEFAULT_CONFIG, _resetConfigCacheForTest, type EngramConfig } from "../../src/config";
import type { Event } from "../../src/types";
import { _resetTZForTest, clearSimulatedTime, tsAtLocalMidnight, dateStrOf } from "../../src/clock";
import {
  runDaemon,
  orchestratorEnabled,
  type SpawnFn,
  type SpawnedAdapter,
} from "../../scripts/daemon";
import type { ReplayResult } from "../../src/replay/service";
import { drainDirty, type NarrateFn } from "../../src/orchestrator/drain";
import { createPending, getLegoByCoord } from "../../src/orchestrator/lego";
import { setupTestDb } from "../orchestrator/test-helpers";

beforeAll(() => {
  process.env.ENGRAM_TZ = "UTC";
  _resetTZForTest();
});

afterEach(() => {
  clearSimulatedTime();
});

// --- Shared fakes (mirror tests/daemon/orchestration.test.ts) --------------

/** Synthetic adapter: yields the given NDJSON lines, then exits with `code`. */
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

/** Enables the `git` source (its adapter file exists on disk → passes the
 *  enabledSources existence check). The fake spawnFn never touches the FS. */
function gitOnlyConfig(): EngramConfig {
  return {
    ...DEFAULT_CONFIG,
    sources: {
      git: { roots: ["/tmp/no-such-path"], connected: true },
    },
  };
}

/** A DB in a file, because --full needs a file to copy. Tests look for the `.pre-full-<date>` copy
 *  in the returned dir. */
function makeFileDb(): { db: Database; path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "ws1-catchup-full-"));
  const path = join(dir, "engram.db");
  return { db: openDb(path), path, dir };
}

const REAL_NOW = 1_800_000_000;
const CATCHUP_DAYS = 7;
const CATCHUP_START = REAL_NOW - CATCHUP_DAYS * 86400;
const CATCHUP_END = REAL_NOW;

// ---------------------------------------------------------------------------
// (a) the watermark is ignored
// ---------------------------------------------------------------------------

describe("runCatchup --full ignores the watermark", () => {
  it("full=false keeps the watermark cap (effectiveSince = max(watermark, catchupStart))", async () => {
    const { db } = makeFileDb();
    const watermark = CATCHUP_START + 5 * 86400; // newer than the window start
    setLastPollTs(db, "git", watermark);

    let since = -1;
    const spawnFn: SpawnFn = (_source, sinceTs) => {
      since = sinceTs;
      return cannedAdapter([], 0);
    };

    await runDaemon({
      db,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: false,
      realNowSec: () => REAL_NOW,
      spawnFn,
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    expect(since).toBe(watermark);
    db.close();
  });

  it("full=true bypasses the watermark (effectiveSince = catchupStart)", async () => {
    const { db } = makeFileDb();
    const watermark = CATCHUP_START + 5 * 86400;
    setLastPollTs(db, "git", watermark);

    let since = -1;
    const spawnFn: SpawnFn = (_source, sinceTs) => {
      since = sinceTs;
      return cannedAdapter([], 0);
    };

    await runDaemon({
      db,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: true,
      realNowSec: () => REAL_NOW,
      spawnFn,
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    expect(since).toBe(CATCHUP_START);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// (b) the legos of the window are deleted, raw_events stay, a snapshot is taken
// ---------------------------------------------------------------------------

describe("runCatchup --full deletes the legos of the window", () => {
  it("deletes ONLY the window's legos, leaves raw_events untouched, snapshots first", async () => {
    const { db, dir } = makeFileDb();

    // Seed legos: 2 in-window, 1 strictly before, 1 exactly at end (excluded by
    // the half-open `start_ts < catchupEnd` predicate).
    createPending(db, { coord: "D-in-1", grain: "day", start_ts: CATCHUP_START + 86400, end_ts: CATCHUP_START + 2 * 86400 });
    createPending(db, { coord: "D-in-2", grain: "day", start_ts: CATCHUP_END - 86400, end_ts: CATCHUP_END });
    createPending(db, { coord: "D-before", grain: "day", start_ts: CATCHUP_START - 86400, end_ts: CATCHUP_START });
    createPending(db, { coord: "D-at-end", grain: "day", start_ts: CATCHUP_END, end_ts: CATCHUP_END + 86400 });

    // Seed raw_events directly (bypass insertEvent's cascade so the count is exact).
    const insRaw = db.prepare(
      `INSERT INTO raw_events (ts, source, type, payload, natural_id) VALUES (?, ?, ?, ?, ?)`,
    );
    insRaw.run(CATCHUP_START + 100, "git", "commit_pushed", "{}", "n1");
    insRaw.run(CATCHUP_START + 200, "git", "commit_pushed", "{}", "n2");
    insRaw.run(CATCHUP_START - 999, "git", "commit_pushed", "{}", "n3");
    const rawBefore = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;

    await runDaemon({
      db,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: true,
      realNowSec: () => REAL_NOW,
      spawnFn: () => cannedAdapter([], 0), // no new events arrive
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    // In-window legos wiped; out-of-window legos kept.
    expect(getLegoByCoord(db, "D-in-1")).toBeNull();
    expect(getLegoByCoord(db, "D-in-2")).toBeNull();
    expect(getLegoByCoord(db, "D-before")).not.toBeNull();
    expect(getLegoByCoord(db, "D-at-end")).not.toBeNull();

    // raw_events APPEND-ONLY: count unchanged.
    const rawAfter = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;
    expect(rawAfter).toBe(rawBefore);
    expect(rawAfter).toBe(3);

    // Snapshot sidecar written before the wipe (recovery path).
    const snaps = readdirSync(dir).filter((f) => f.startsWith("engram.db.pre-full-"));
    expect(snaps.length).toBe(1);

    db.close();
  });

  it("takes a complete snapshot while another process reads the DB", async () => {
    const { db, path, dir } = makeFileDb();
    const reader = new Database(path);
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM legos").get(); // the open read keeps later writes in the WAL file
    createPending(db, { coord: "D-late", grain: "day", start_ts: CATCHUP_START + 86400, end_ts: CATCHUP_START + 2 * 86400 });

    await runDaemon({
      db,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: true,
      realNowSec: () => REAL_NOW,
      spawnFn: () => cannedAdapter([], 0),
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    reader.close();
    expect(getLegoByCoord(db, "D-late")).toBeNull();
    const snapPath = join(dir, readdirSync(dir).find((f) => f.startsWith("engram.db.pre-full-"))!);
    const snap = new Database(snapPath);
    expect(getLegoByCoord(snap, "D-late")).not.toBeNull();
    expect(statSync(snapPath).mode & 0o077).toBe(0);
    snap.close();
    db.close();
  });

  it("snaps the wipe window DOWN to local midnight so the whole leading day is rebuilt", async () => {
    // CATCHUP_START is in the middle of a day (08:00 UTC here). A lego from the morning of that day must
    // be deleted too; otherwise the first day keeps half of its old narrations.
    const { db } = makeFileDb();
    const leadingMidnight = tsAtLocalMidnight(dateStrOf(CATCHUP_START));
    expect(leadingMidnight).toBeLessThan(CATCHUP_START); // sanity: the window start isn't midnight

    // Leading day's morning (≥ that day's midnight, < the wall-clock start):
    createPending(db, { coord: "D-leading-morning", grain: "day", start_ts: leadingMidnight, end_ts: leadingMidnight + 86400 });
    // The full day BEFORE the leading day — still outside the snapped window:
    createPending(db, { coord: "D-prior-day", grain: "day", start_ts: leadingMidnight - 86400, end_ts: leadingMidnight });

    await runDaemon({
      db,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: true,
      realNowSec: () => REAL_NOW,
      spawnFn: () => cannedAdapter([], 0),
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    });

    expect(getLegoByCoord(db, "D-leading-morning")).toBeNull();  // wiped — window snapped to midnight
    expect(getLegoByCoord(db, "D-prior-day")).not.toBeNull();    // the prior day is untouched
    db.close();
  });

  it("refuses to wipe (throws the GUARD, not an incidental copy error) on an in-memory DB", async () => {
    // bun:sqlite reports `.filename === ":memory:"` (TRUTHY) for an in-memory DB
    // — NOT "". So the guard must explicitly catch ":memory:"; otherwise it
    // would reach the snapshot and fail there for another reason.
    // Assert the guard's SPECIFIC message fired .
    const memDb = openDb(":memory:");

    let threw = false;
    let errMsg = "";
    await runDaemon({
      db: memDb,
      config: gitOnlyConfig(),
      catchupDays: CATCHUP_DAYS,
      full: true,
      realNowSec: () => REAL_NOW,
      spawnFn: () => cannedAdapter([], 0),
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      isTty: false,
      log: () => {},
      logErr: () => {},
      sleep: async () => {},
      maxTicks: 0,
    }).catch((err) => {
      threw = true;
      errMsg = String(err);
    });

    expect(threw).toBe(true);
    // The GUARD message (distinct from the "DB snapshot → … failed" copy error).
    expect(errMsg).toContain("in-memory/unnamed DB");
    // And no `:memory:.pre-full-*` sidecar was ever written (guard ran first).
    const strays = readdirSync(process.cwd()).filter((f) => f.startsWith(":memory:.pre-full-"));
    expect(strays.length).toBe(0);
    memDb.close();
  });

  it("does NOT wipe when the snapshot copy fails (legos preserved, wipe never ran)", async () => {
    const { db, dir } = makeFileDb();
    // One in-window lego that must survive a failed snapshot.
    createPending(db, { coord: "D-survives", grain: "day", start_ts: CATCHUP_START + 86400, end_ts: CATCHUP_START + 2 * 86400 });

    // Make the DB's directory read-only, so that the snapshot fails. It must throw before the DELETE.
    chmodSync(dir, 0o555);
    let threw = false;
    let errMsg = "";
    try {
      await runDaemon({
        db,
        config: gitOnlyConfig(),
        catchupDays: CATCHUP_DAYS,
        full: true,
        realNowSec: () => REAL_NOW,
        spawnFn: () => cannedAdapter([], 0),
        catchupReplayFn: async () => zeroReplay(),
        replayFn: async () => zeroReplay(),
        isTty: false,
        log: () => {},
        logErr: () => {},
        sleep: async () => {},
        maxTicks: 0,
      });
    } catch (err) {
      threw = true;
      errMsg = String(err);
    } finally {
      chmodSync(dir, 0o755); // restore so the temp dir stays cleanable
    }

    expect(threw).toBe(true);
    expect(errMsg).toContain("snapshot"); // the "DB snapshot → … failed; refusing to wipe" path
    // The wipe must NOT have run — the in-window lego is still present.
    expect(getLegoByCoord(db, "D-survives")).not.toBeNull();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// (e) events that are already stored get their placeholders back
// ---------------------------------------------------------------------------

describe("runCatchup --full — dedup-gap closed by rehydrate", () => {
  it("rebuilds atom+day placeholders for already-ingested events that dedup-skip the re-fetch", async () => {
    const savedOrch = process.env.ENGRAM_ORCHESTRATOR;
    // Unset → insertEvent routes through the orchestrator (gate is !== "0"), but
    // runAdapter's triggerOrchestrate stays OFF (it's gated === "1") → no
    // debounce-timer leak and no real narrator is ever constructed.
    delete process.env.ENGRAM_ORCHESTRATOR;
    try {
      const { db } = makeFileDb();

      // 1. Seed raw_events ALREADY present for the window via insertEvent (which
      //    also creates pending placeholders), then mark them 'done' to model a
      //    previously-narrated window. Two claude events → 2 atoms + 1 day + 1 week.
      const tIn = CATCHUP_START + 2 * 86400;
      const subjects = [{ id: "nora", kind: "person", role: "actor" }] as const;
      const seedEvents: Event[] = [
        { ts: tIn, source: "claude", type: "user_said", payload: { text: "hi", uuid: "rh1" }, subjects: [...subjects] },
        { ts: tIn + 30, source: "claude", type: "assistant_said", payload: { text: "yo", uuid: "rh2" }, subjects: [...subjects] },
      ];
      for (const e of seedEvents) insertEvent(db, e);
      db.prepare(`UPDATE legos SET state='done' WHERE start_ts >= ? AND start_ts < ?`).run(CATCHUP_START, CATCHUP_END);
      const rawBefore = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;
      expect(rawBefore).toBe(2);

      // 2. Stub adapter RE-YIELDS THE SAME events → INSERT OR IGNORE dedup hit,
      //    no cascade. (Enabled source is the git slot, but the stub yields claude
      //    lines; insertEvent keys off each line's own `source`, so this is fine.)
      const spawnFn: SpawnFn = () => cannedAdapter(seedEvents.map((e) => JSON.stringify(e)), 0);

      await runDaemon({
        db,
        config: gitOnlyConfig(),
        catchupDays: CATCHUP_DAYS,
        full: true,
        realNowSec: () => REAL_NOW,
        spawnFn,
        catchupReplayFn: async () => zeroReplay(), // stub → no narration
        replayFn: async () => zeroReplay(),
        isTty: false,
        log: () => {},
        logErr: () => {},
        sleep: async () => {},
        maxTicks: 0,
      });

      // 3. After wipe → dedup-fetch → rehydrate: placeholders are REBUILT (not
      //    empty), even though the fetch itself created nothing (dedup-skip).
      const pendAtoms = (db
        .query(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom' AND state='pending' AND start_ts >= ? AND start_ts < ?`)
        .get(CATCHUP_START, CATCHUP_END) as { n: number }).n;
      const pendDays = (db
        .query(`SELECT COUNT(*) AS n FROM legos WHERE grain='day' AND state='pending' AND start_ts >= ? AND start_ts < ?`)
        .get(CATCHUP_START, CATCHUP_END) as { n: number }).n;
      expect(pendAtoms).toBeGreaterThan(0);
      expect(pendDays).toBeGreaterThan(0);

      // raw_events still append-only / untouched.
      const rawAfter = (db.query(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;
      expect(rawAfter).toBe(rawBefore);

      db.close();
    } finally {
      if (savedOrch === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
      else process.env.ENGRAM_ORCHESTRATOR = savedOrch;
    }
  });
});

// ---------------------------------------------------------------------------
// (c) orchestrator gate: on unless "0"
// ---------------------------------------------------------------------------

describe("orchestratorEnabled() is on unless the value is 0", () => {
  const saved = process.env.ENGRAM_ORCHESTRATOR;
  afterEach(() => {
    if (saved === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
    else process.env.ENGRAM_ORCHESTRATOR = saved;
  });

  it("true when env unset (default ON — matches insertEvent's !== '0' gate)", () => {
    delete process.env.ENGRAM_ORCHESTRATOR;
    expect(orchestratorEnabled()).toBe(true);
  });

  it("false ONLY when explicitly '0'", () => {
    process.env.ENGRAM_ORCHESTRATOR = "0";
    expect(orchestratorEnabled()).toBe(false);
  });

  it("true for '1' and any other value", () => {
    process.env.ENGRAM_ORCHESTRATOR = "1";
    expect(orchestratorEnabled()).toBe(true);
    process.env.ENGRAM_ORCHESTRATOR = "yes";
    expect(orchestratorEnabled()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (d) a day-partitioned drain logs one line
// ---------------------------------------------------------------------------

describe("drainDirty dayPartitioned logs one line", () => {
  it("logs '[drain] day-partitioned: <N> days'", async () => {
    const db = setupTestDb();
    createPending(db, { coord: "D-2026-05-15", grain: "day", start_ts: 100, end_ts: 86500 });
    createPending(db, { coord: "D-2026-05-16", grain: "day", start_ts: 90000, end_ts: 176400 });
    db.prepare(`UPDATE legos SET state='dirty' WHERE grain='day'`).run();

    const lines: string[] = [];
    const okNarrate: NarrateFn = async () => ({ ok: true, content: "c", summary: "s", elapsedMs: 1 });

    await drainDirty(db, okNarrate, { dayPartitioned: true, log: (m) => lines.push(m) });

    expect(lines.some((l) => l.includes("day-partitioned: 2 days"))).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// --full spam review — ONE continuous process: scan → emit → approve → continue
// ---------------------------------------------------------------------------

describe("runCatchup --full — interactive spam review", () => {
  let savedCfg: string | undefined;
  afterEach(() => {
    if (savedCfg === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = savedCfg;
    _resetConfigCacheForTest();
  });

  function gmailUserConfig() {
    return {
      ...gitOnlyConfig(),
      user: { primary: { email: "me@x.com" }, timezone: "UTC" },
    };
  }

  it("emits the review, awaits approval, applies the final hides, then narrates — one process", async () => {
    const savedOrch = process.env.ENGRAM_ORCHESTRATOR;
    delete process.env.ENGRAM_ORCHESTRATOR; // insertEvent → orchestrator placeholder; trigger stays off (=== '1')
    const { db, dir } = makeFileDb();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ ...DEFAULT_CONFIG }));
    savedCfg = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = cfgPath;
    _resetConfigCacheForTest();
    try {
      const insRaw = db.prepare(`INSERT INTO raw_events (ts, source, type, payload, natural_id) VALUES (?,?,?,?,?)`);
      // Two score>=50 senders (List-Unsubscribe ×12 → 65). The approval will RESCUE one.
      for (let i = 0; i < 12; i++) insRaw.run(CATCHUP_START + 100 + i, "gmail", "email_received", JSON.stringify({ sender: "bulk@spam.com", list_unsubscribe: "<x>", subject: `m${i}` }), `b${i}`);
      for (let i = 0; i < 12; i++) insRaw.run(CATCHUP_START + 200 + i, "gmail", "email_received", JSON.stringify({ sender: "rescue@x.com", list_unsubscribe: "<x>", subject: `r${i}` }), `r${i}`);
      // A KEPT (unfiltered) in-window claude event → proves rehydrate ran after the wipe.
      const subj = [{ id: "nora", kind: "person", role: "actor" }];
      insertEvent(db, { ts: CATCHUP_START + 3 * 86400, source: "claude", type: "user_said", payload: { text: "hi", uuid: "k1" }, subjects: subj } as any);

      let reviewSeenByApproval: any = null;
      let narrateCalled = false;
      const logLines: string[] = [];
      await runDaemon({
        db,
        config: gmailUserConfig(),
        catchupDays: CATCHUP_DAYS,
        full: true,
        realNowSec: () => REAL_NOW,
        spawnFn: () => cannedAdapter([], 0),
        catchupReplayFn: async () => { narrateCalled = true; return zeroReplay(); },
        replayFn: async () => zeroReplay(),
        // The agent's approval: rescue one of the two proposed senders.
        readApproval: async (review) => { reviewSeenByApproval = review; return { unhide: ["rescue@x.com"] }; },
        isTty: false, log: (m: string) => logLines.push(m), logErr: () => {}, sleep: async () => {}, maxTicks: 0,
      });

      // The review was emitted inline AND handed to the approval callback.
      const reviewEv = logLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e && e.event === "catchup_review");
      expect(reviewEv).toBeTruthy();
      expect(reviewEv.auto_hidden.some((r: any) => r.name === "bulk@spam.com")).toBe(true);
      expect(reviewEv.auto_hidden.some((r: any) => r.name === "rescue@x.com")).toBe(true);
      expect(reviewSeenByApproval?.auto_hidden?.length).toBe(2);

      // Final hides applied: bulk hidden, rescue NOT (it was unhidden by the approval).
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect((cfg.filter_rules ?? []).some((r: any) => r.match.value === "bulk@spam.com")).toBe(true);
      expect((cfg.filter_rules ?? []).some((r: any) => r.match.value === "rescue@x.com")).toBe(false);

      // It CONTINUED in the SAME process: narrate ran, and rehydrate rebuilt the kept claude atom.
      expect(narrateCalled).toBe(true);
      const pendAtoms = (db.query(`SELECT COUNT(*) AS n FROM legos WHERE grain='atom' AND state='pending' AND start_ts >= ? AND start_ts < ?`).get(CATCHUP_START, CATCHUP_END) as { n: number }).n;
      expect(pendAtoms).toBeGreaterThan(0);
      // No checkpoint marker anywhere — one process, no second command.
      expect(getState(db, "catchup_full_checkpoint")).toBeUndefined();
    } finally {
      if (savedOrch === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
      else process.env.ENGRAM_ORCHESTRATOR = savedOrch;
      db.close();
    }
  });

  it("with no flagged senders skips the review entirely and narrates", async () => {
    const savedOrch = process.env.ENGRAM_ORCHESTRATOR;
    delete process.env.ENGRAM_ORCHESTRATOR;
    try {
      const { db } = makeFileDb();
      // A claude event, NO gmail → empty review → no pause.
      const subj = [{ id: "nora", kind: "person", role: "actor" }];
      insertEvent(db, { ts: CATCHUP_START + 2 * 86400, source: "claude", type: "user_said", payload: { text: "hi", uuid: "n1" }, subjects: subj } as any);

      let approvalCalled = false;
      let narrateCalled = false;
      const logLines: string[] = [];
      await runDaemon({
        db, config: gitOnlyConfig(), catchupDays: CATCHUP_DAYS, full: true,
        realNowSec: () => REAL_NOW, spawnFn: () => cannedAdapter([], 0),
        catchupReplayFn: async () => { narrateCalled = true; return zeroReplay(); },
        replayFn: async () => zeroReplay(),
        readApproval: async () => { approvalCalled = true; return {}; },
        isTty: false, log: (m: string) => logLines.push(m), logErr: () => {}, sleep: async () => {}, maxTicks: 0,
      });

      expect(approvalCalled).toBe(false); // nothing flagged → no pause for approval
      expect(narrateCalled).toBe(true);   // still narrates
      const reviewEv = logLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e && e.event === "catchup_review");
      expect(reviewEv).toBeUndefined();   // no review emitted
      db.close();
    } finally {
      if (savedOrch === undefined) delete process.env.ENGRAM_ORCHESTRATOR;
      else process.env.ENGRAM_ORCHESTRATOR = savedOrch;
    }
  });
});
