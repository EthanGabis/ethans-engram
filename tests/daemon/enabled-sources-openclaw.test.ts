// Verifies that openclaw appears in enabled sources when sources.openclaw.path
// is set AND the adapter file exists on disk.

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { openDb } from "../../src/db";
import { DEFAULT_CONFIG, type EngramConfig } from "../../src/config";
import { runDaemon, type SpawnFn, type ReplayFn, type SpawnedAdapter, type SourceName } from "../../scripts/daemon";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

function makeTempLock(): string {
  const dir = mkdtempSync(join(tmpdir(), "engram-openclaw-test-"));
  return join(dir, "daemon.lock");
}

function makeDb() {
  return openDb(":memory:");
}

function cannedAdapter(lines: string[], code: number = 0): SpawnedAdapter {
  async function* iter() {
    for (const line of lines) yield line;
  }
  return { lines: iter(), exited: Promise.resolve(code) };
}

function zeroReplay() {
  return Promise.resolve({
    events_processed: 0,
    atoms_narrated: 0,
    sessions_narrated: 0,
    days_narrated: 0,
    weeks_narrated: 0,
    dirty_backlog_remaining: 0,
  });
}

describe("enabledSources — openclaw", () => {
  it("openclaw is spawned when sources.openclaw.path is set and adapter file exists", async () => {
    const db = makeDb();

    // Point openclaw.path to any non-empty string — the adapter file
    // scripts/adapters/openclaw.ts is being created by Task 1 and will be
    // present on disk by the time this test runs. The path value itself is
    // only used by the adapter process; enabledSources only checks its truthiness.
    const cfg: EngramConfig = {
      ...DEFAULT_CONFIG,
      sources: {
        openclaw: { path: "/tmp/openclaw-agents", connected: true },
      },
    };

    const spawned: SourceName[] = [];
    const spawnFn: SpawnFn = (source) => {
      spawned.push(source);
      return cannedAdapter([], 0);
    };

    const replayFn: ReplayFn = async () => zeroReplay();

    await runDaemon({
      db,
      config: cfg,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      sleep: async () => {},
      lockPath: makeTempLock(),
    });

    expect(spawned).toContain("openclaw");
  });

  it("openclaw is NOT spawned when sources.openclaw is absent", async () => {
    const db = makeDb();

    const cfg: EngramConfig = {
      ...DEFAULT_CONFIG,
      sources: {
        // explicitly omit openclaw
        git: { roots: ["/tmp/no-such-path"], connected: true },
      },
    };

    const spawned: SourceName[] = [];
    const spawnFn: SpawnFn = (source) => {
      spawned.push(source);
      return cannedAdapter([], 0);
    };

    const replayFn: ReplayFn = async () => zeroReplay();

    await runDaemon({
      db,
      config: cfg,
      pollIntervalSec: 300,
      maxTicks: 1,
      spawnFn,
      replayFn,
      isTty: false,
      sleep: async () => {},
      lockPath: makeTempLock(),
    });

    expect(spawned).not.toContain("openclaw");
  });
});
