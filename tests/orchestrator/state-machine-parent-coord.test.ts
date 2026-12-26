// V7 post-tick-removal — verifies the unconditional fractal-clustering path in state-machine:
//   1. onEventInserted sets parent_coord on new atoms to the day coord.
//   2. onEventInserted does NOT create a tick lego (tick grain was dropped in V7).
//   3. onEventInserted does NOT create a session lego (only atom/day/week are created).
//
// WHY SUBPROCESSES FOR EVERYTHING:
// `src/orchestrator/state-machine.ts` may capture module-level constants at
// init. Bun's `bun test` runs all test files in a single process and the ESM
// module cache is SHARED across files. So if any other test file (e.g.
// state-machine.test.ts, drain.test.ts) imports state-machine first the module
// is permanently locked for the entire run. A dynamic `await import` after
// mutating `process.env` returns the already-cached module and the capture
// doesn't re-run.
//
// The reliable fix: never import state-machine in this file's process. Run the
// scenario in a child `bun` subprocess with the desired env, dump a JSON result
// to stdout, and assert against the parsed result. Each subprocess gets a
// fresh module graph, so the capture runs under the env we set.

import { describe, it, expect, beforeAll } from "bun:test";

// Anchor: 2026-05-15T17:30:00Z. ENGRAM_TZ=UTC in the child env makes the day
// coord deterministic — no DST surprises shifting it to D-2026-05-14.
const ANCHOR_TS = Math.floor(Date.UTC(2026, 4, 15, 17, 30, 0) / 1000);
const EXPECTED_DAY_COORD = "D-2026-05-15";

// import.meta.dir → /…/tests/orchestrator. Repo root is two parents up. We
// embed absolute paths in the subprocess script so the test is location-
// independent regardless of the child's cwd.
const REPO_ROOT = import.meta.dir + "/../..";

interface ScenarioResult {
  parent_coord: string | null;
  atomCount: number;
  tickCount: number;
  sessionCount: number;
  dayCount: number;
  weekCount: number;
}

/**
 * Spin up a child `bun` process with the given env overrides, run a single
 * `onEventInserted` against a fresh in-memory DB, and return the lego counts
 * + the atom's parent_coord as JSON.
 */
function runScenario(extraEnv: Record<string, string | undefined> = {}): ScenarioResult {
  const script = [
    `import { Database } from "bun:sqlite";`,
    `import { applyV6Schema } from "${REPO_ROOT}/src/orchestrator/schema";`,
    `import { _resetTZForTest } from "${REPO_ROOT}/src/clock";`,
    `import { onEventInserted } from "${REPO_ROOT}/src/orchestrator/state-machine";`,
    ``,
    `_resetTZForTest();`,
    `const db = new Database(":memory:");`,
    `applyV6Schema(db);`,
    `const ts = ${ANCHOR_TS};`,
    // Use an ACTIVE claude user_said — under legacy that opens a session;
    // under FRACTAL_CLUSTERS=1 the session-creation path is skipped. Same
    // scenario, different expected outcomes per flag.
    `const row = db.prepare("INSERT INTO raw_events (ts, source, type, payload, active) VALUES (?, ?, ?, ?, ?) RETURNING id").get(ts, "claude", "user_said", JSON.stringify({ sessionId: "s1" }), 1);`,
    `onEventInserted(db, { id: row.id, ts, source: "claude", type: "user_said", payload: { sessionId: "s1" }, subjects: [], active: true });`,
    `const atom = db.prepare("SELECT parent_coord FROM legos WHERE grain='atom' LIMIT 1").get();`,
    `const count = (g) => db.prepare("SELECT COUNT(*) AS n FROM legos WHERE grain=?").get(g).n;`,
    `console.log(JSON.stringify({`,
    `  parent_coord: atom ? atom.parent_coord : null,`,
    `  atomCount: count("atom"),`,
    `  tickCount: count("tick"),`,
    `  sessionCount: count("session"),`,
    `  dayCount: count("day"),`,
    `  weekCount: count("week"),`,
    `}));`,
  ].join("\n");

  // Start from parent env, then apply overrides. `undefined` deletes a key.
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") childEnv[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  // Force UTC for deterministic day coord regardless of host TZ.
  childEnv.ENGRAM_TZ = "UTC";

  const proc = Bun.spawnSync({
    cmd: ["bun", "-e", script],
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) {
    throw new Error(
      `scenario subprocess failed (exit ${proc.exitCode})\n` +
        `env override: ${JSON.stringify(extraEnv)}\n` +
        `stdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  return JSON.parse(stdout) as ScenarioResult;
}

describe("V7 post-tick-removal — atom parent_coord behavior", () => {
  // One subprocess per describe block (via beforeAll) — cheaper than one per
  // test, and the scenario is deterministic so reusing the result is safe.
  let result: ScenarioResult;
  beforeAll(() => {
    result = runScenario();
  });

  it("sets parent_coord on new atom to the covering day coord", () => {
    expect(result.parent_coord).toBe(EXPECTED_DAY_COORD);
  });

  it("does NOT create a tick lego", () => {
    expect(result.tickCount).toBe(0);
  });

  it("does NOT create a session lego (even for active events that would normally open one)", () => {
    expect(result.sessionCount).toBe(0);
  });

  it("still creates atom + day + week legos (only tick/session paths are skipped)", () => {
    expect(result.atomCount).toBe(1);
    expect(result.dayCount).toBe(1);
    expect(result.weekCount).toBe(1);
  });
});

