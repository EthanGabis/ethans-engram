// Heatfind vector-drain wiring tests — proves the daemon embeds newly-narrated
// legos into lego_vectors after each replay (live tick + post-catchup), via the
// injectable vectorDrainFn. Hermetic: the injected drain uses a deterministic
// mockEmbed, so NO Ollama call ever happens. Mirrors tests/daemon/orchestration.test.ts.

import { describe, it, expect, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/db";
import { DEFAULT_CONFIG, type EngramConfig } from "../../src/config";
import { clearSimulatedTime } from "../../src/clock";
import { runDaemon, type SpawnedAdapter } from "../../scripts/daemon";
import type { ReplayResult } from "../../src/replay/service";
import { vectorCount, loadAllVectors, vectorsTableExists } from "../../src/db/lego-vectors";
import { drainVectors } from "../../src/heatfind/drain-vectors";

function makeDb() {
  return openDb(":memory:");
}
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

// Deterministic, Ollama-free embed (same shape as src/heatfind/drain-vectors.test.ts).
const mockEmbed = async (texts: string[], _kind: "query" | "doc") =>
  texts.map((t) => { const h = [...t].reduce((s, c) => s + c.charCodeAt(0), 0); return [Math.sin(h), Math.cos(h), (h % 13) / 13]; });
const dayOf = (ts: number) => String(Math.floor(ts / 86400));

/** Real drainVectors wired to the fake embed + a call spy — the daemon's vectorDrainFn in tests. */
function makeFakeDrain() {
  let calls = 0;
  const fn = async (d: Database) => { calls += 1; return drainVectors(d, { embed: mockEmbed, dayOf }); };
  return { fn, calls: () => calls };
}
const seedLego = (db: Database, coord: string, summary: string, dayN: number) =>
  db.query(`INSERT INTO legos (coord, grain, start_ts, end_ts, state, summary, updated_ts) VALUES (?, 'atom', ?, ?, 'done', ?, 0)`)
    .run(coord, dayN * 86400, dayN * 86400, summary);

afterEach(() => clearSimulatedTime());

const base = {
  spawnFn: () => cannedAdapter(),
  replayFn: async () => zeroReplay(),
  sleep: async () => {},
  isTty: false,
  log: () => {},
};

describe("heatfind vector drain — daemon wiring", () => {
  it("live tick: indexes done legos into lego_vectors (table created lazily)", async () => {
    const db = makeDb();
    seedLego(db, "A", "alpha topic", 1);
    seedLego(db, "B", "beta topic", 2);
    expect(vectorsTableExists(db)).toBe(false); // no index before the tick
    const drain = makeFakeDrain();

    await runDaemon({ ...base, db, config: gitOnlyConfig(), maxTicks: 1, vectorDrainFn: drain.fn, logErr: () => {} });

    expect(drain.calls()).toBe(1);
    expect(vectorCount(db)).toBe(2);
    expect([...loadAllVectors(db).keys()].sort()).toEqual(["A", "B"]);
  });

  it("catchup: indexes the whole done backlog in one post-catchup pass", async () => {
    const db = makeDb();
    for (let i = 0; i < 3; i++) seedLego(db, "L" + i, "topic " + i, i); // 3 legos across 3 days
    const drain = makeFakeDrain();

    await runDaemon({
      ...base, db, config: gitOnlyConfig(),
      catchupDays: 7, maxTicks: 0, realNowSec: () => 100 * 86400,
      catchupReplayFn: async () => zeroReplay(), vectorDrainFn: drain.fn, logErr: () => {},
    });

    expect(drain.calls()).toBe(1); // catchup drains once (maxTicks:0 → no live tick)
    expect(vectorCount(db)).toBe(3);
  });

  it("embed failure is isolated: tick survives, legos untouched, error logged", async () => {
    const db = makeDb();
    seedLego(db, "A", "alpha topic", 1);
    const errs: string[] = [];
    const throwingDrain = async () => { throw new Error("ollama /api/embed 500"); };

    const results = await runDaemon({
      ...base, db, config: gitOnlyConfig(), maxTicks: 1,
      vectorDrainFn: throwingDrain, logErr: (m) => errs.push(m),
    });

    expect(results.length).toBe(1);
    expect(results[0]!.mode).toBe("live");
    expect((db.query(`SELECT COUNT(*) c FROM legos WHERE state='done'`).get() as { c: number }).c).toBe(1);
    expect(vectorCount(db)).toBe(0); // drain threw → nothing indexed
    expect(errs.some((m) => m.includes("[heatfind]"))).toBe(true);
  });

  it("no-op when nothing is stale: hook is called but writes nothing", async () => {
    const db = makeDb(); // zero legos
    const drain = makeFakeDrain();

    await runDaemon({ ...base, db, config: gitOnlyConfig(), maxTicks: 1, vectorDrainFn: drain.fn, logErr: () => {} });

    expect(drain.calls()).toBe(1);
    expect(vectorCount(db)).toBe(0);
  });
});
