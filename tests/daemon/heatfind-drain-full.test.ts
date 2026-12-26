// Heatfind --full vector wipe — proves a --full catchup ARCHIVES + WIPES the
// window's vectors alongside its legos (derived data follows the legos lifecycle),
// and leaves out-of-window vectors intact. Hermetic (fake embed, no Ollama).
// Mirrors tests/daemon/catchup-full.test.ts (R2 window-wipe).

import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/db";
import { DEFAULT_CONFIG, type EngramConfig } from "../../src/config";
import { _resetTZForTest, clearSimulatedTime } from "../../src/clock";
import { runDaemon, type SpawnedAdapter } from "../../scripts/daemon";
import type { ReplayResult } from "../../src/replay/service";
import { drainVectors } from "../../src/heatfind/drain-vectors";
import { vectorCount, loadAllVectors } from "../../src/db/lego-vectors";

beforeAll(() => { process.env.ENGRAM_TZ = "UTC"; _resetTZForTest(); });
afterEach(() => clearSimulatedTime());

function cannedAdapter(lines: string[] = [], code = 0): SpawnedAdapter {
  async function* iter() { for (const line of lines) yield line; }
  return { lines: iter(), exited: Promise.resolve(code) };
}
function zeroReplay(): ReplayResult {
  return { events_processed: 0, atoms_narrated: 0, sessions_narrated: 0, days_narrated: 0, weeks_narrated: 0, dirty_backlog_remaining: 0 };
}
function gitOnlyConfig(): EngramConfig {
  return { ...DEFAULT_CONFIG, sources: { git: { roots: ["/tmp/no-such-path"], connected: true } } };
}
function makeFileDb(): { db: Database; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "heatfind-full-"));
  return { db: openDb(join(dir, "engram.db")), dir };
}
const mockEmbed = async (texts: string[], _k: "query" | "doc") =>
  texts.map((t) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; });
const dayOf = (ts: number) => String(Math.floor(ts / 86400));
const seedDone = (db: Database, coord: string, summary: string, startTs: number) =>
  db.query(`INSERT INTO legos (coord, grain, start_ts, end_ts, state, summary, updated_ts) VALUES (?, 'atom', ?, ?, 'done', ?, 0)`)
    .run(coord, startTs, startTs, summary);

const REAL_NOW = 1_800_000_000, CATCHUP_DAYS = 7;
const CATCHUP_START = REAL_NOW - CATCHUP_DAYS * 86400, CATCHUP_END = REAL_NOW;

describe("heatfind --full — archive + wipe the window's vectors", () => {
  it("wipes in-window vectors with the legos, keeps out-of-window vectors, logs the count", async () => {
    const { db } = makeFileDb();
    // 2 in-window done legos + 1 strictly before the window.
    seedDone(db, "A-in", "alpha topic in window", CATCHUP_START + 2 * 86400);
    seedDone(db, "B-in", "beta topic in window", CATCHUP_END - 86400);
    seedDone(db, "C-before", "gamma topic before window", CATCHUP_START - 5 * 86400);
    await drainVectors(db, { embed: mockEmbed, dayOf }); // build all 3 vectors
    expect(vectorCount(db)).toBe(3);

    const logs: string[] = [];
    await runDaemon({
      db, config: gitOnlyConfig(), catchupDays: CATCHUP_DAYS, full: true,
      realNowSec: () => REAL_NOW,
      spawnFn: () => cannedAdapter(),
      catchupReplayFn: async () => zeroReplay(),
      replayFn: async () => zeroReplay(),
      vectorDrainFn: async (d) => drainVectors(d, { embed: mockEmbed, dayOf }),
      isTty: false, log: (m) => logs.push(m), logErr: () => {}, sleep: async () => {}, maxTicks: 0,
    });

    const after = loadAllVectors(db);
    expect(after.has("A-in")).toBe(false);     // in-window vectors wiped with the legos
    expect(after.has("B-in")).toBe(false);
    expect(after.has("C-before")).toBe(true);  // out-of-window vector untouched
    expect(vectorCount(db)).toBe(1);

    const wipeEv = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e && e.event === "catchup_full_wipe");
    expect(wipeEv?.deleted_vectors).toBe(2);
    db.close();
  });
});
