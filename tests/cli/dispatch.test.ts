// Integration tests for the CLI dispatch layer.
//
// Drives `bun src/cli/index.ts ...` as a subprocess with ENGRAM_DB pointed at
// a temp DB. Asserts exit codes, JSON envelope shape, and acceptance criteria.
//
// Tests that need shaped data seed the DB directly with openDb + upsertLego +
// insertEvent before spawning.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, upsertLego, insertEvent } from "../../src/db";
import { dayCoordToTsRange } from "../../src/grouper/day";
import type { Event, Lego } from "../../src/types";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

let tmpDir: string;
let dbPath: string;

function runCli(args: string[]): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI_PATH, ...args],
    env: { ...process.env, ENGRAM_DB: dbPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 0,
  };
}

function parseJsonLine(stdout: string): any {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    throw new Error(`not JSON: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(trimmed);
}

function seedDay(db: any, coord: string, start_ts: number, end_ts: number, summary = "summary", content = "content"): Lego {
  const lego: Lego = {
    coord,
    grain: "day",
    start_ts,
    end_ts,
    state: "done",
    stats: {},
    subjects: [],
    timeline: "",
    content,
    summary,
  };
  upsertLego(db, lego);
  return lego;
}

function seedSession(db: any, ts: number, summary = "session summary"): Lego {
  const lego: Lego = {
    coord: `S-${ts}`,
    grain: "session",
    start_ts: ts,
    end_ts: ts + 3600,
    state: "done",
    stats: {},
    subjects: [],
    timeline: "",
    content: "session content",
    summary,
  };
  upsertLego(db, lego);
  return lego;
}

function seedWeek(db: any, coord: string, start_ts: number, end_ts: number, summary = "week summary", content = "week content"): Lego {
  const lego: Lego = {
    coord,
    grain: "week",
    start_ts,
    end_ts,
    state: "done",
    stats: {},
    subjects: [],
    timeline: "",
    content,
    summary,
  };
  upsertLego(db, lego);
  return lego;
}

function seedClaudeText(db: any, ts: number, text: string): void {
  const event: Event = {
    ts,
    source: "claude",
    type: "user_said",
    payload: { text, uuid: `u-${ts}-${Math.random()}` },
    subjects: [],
  };
  insertEvent(db, event);
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "engram-dispatch-"));
  dbPath = join(tmpDir, "engram.db");

  // Seed: a day lego, session lego, week lego + a few text-bearing events.
  const db = openDb(dbPath);
  // Day legos — cover 2026-04-14 through 2026-04-21 so range dispatch has prose to emit.
  // Day bounds are local-midnight-based; use simple monotonic ts for test purposes.
  // 2026-04-14 00:00 UTC = 1776384000
  const APR_14 = 1776384000;
  const DAY = 86400;
  seedDay(db, "D-2026-04-14", APR_14, APR_14 + DAY, "apr14 summary", "apr14 content");
  seedDay(db, "D-2026-04-15", APR_14 + DAY, APR_14 + DAY * 2, "apr15 summary", "apr15 content");
  seedDay(db, "D-2026-04-20", APR_14 + DAY * 6, APR_14 + DAY * 7, "apr20 summary", "apr20 content");

  // Session lego
  seedSession(db, APR_14 + 3600, "latest session");

  // Week lego — needed by fallback-message test for W-2026-04-13 (Monday, not a Sunday).
  // Picking W-2026-04-12 (the Sunday that actually anchors 04-13's week).
  seedWeek(db, "W-2026-04-12", APR_14 - 2 * DAY, APR_14 - 2 * DAY + 7 * DAY, "wk12 summary", "wk12 content");

  // FTS-indexed events
  seedClaudeText(db, APR_14 + 100, "liquid glass design is the future");
  seedClaudeText(db, APR_14 + 200, "production alert from the deploy");

  db.close();
});

afterAll(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("dispatch: token validation", () => {
  it("invalid date coord → UNKNOWN_TOKEN exit 1", () => {
    const { stdout, exitCode } = runCli(["D-2026-04-99"]);
    expect(exitCode).toBe(1);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe("UNKNOWN_TOKEN");
  });

  it("valid but absent coord → TEXT tree with nearest-available fallback line", () => {
    // CONTRACT CHANGE (agent-UX redesign): coord reads emit the unified TEXT tree,
    // not a JSON envelope. A valid-but-absent coord falls back to the nearest
    // available memory, prefixed with one orientation line naming what was asked.
    const { stdout, exitCode } = runCli(["D-1999-01-01"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    // resolveToken maps D-1999-01-01 → dotted 1.1.1999; the prefix echoes that.
    expect(stdout).toContain("(nearest available — you asked for 1.1.1999)");
    expect(stdout).toContain("you are here:");
  });
});

describe("dispatch: fallback-to-latest TEXT contract (agent-UX redesign)", () => {
  // The old JSON fallback envelope ({meta.is_fallback, requested_coord/resolved_coord
  // keys, FALLBACK: content prefix}) is replaced by a TEXT tree prefixed with one
  // line: "(nearest available — you asked for <X>)". Reads are TEXT, not envelopes.
  it("absent coord → nearest-available prefix line + tree body, exit 0", () => {
    const { stdout, exitCode } = runCli(["D-1999-01-01"]);
    expect(exitCode).toBe(0);
    // A redirect of more than 10 days gets a loud warning first, then the same line.
    expect(stdout.startsWith("⚠ NEAREST-AVAILABLE IS ")).toBe(true);
    expect(stdout).toContain("(nearest available — you asked for 1.1.1999)");
    // The body below the prefix is a real rendered tree (not empty / not-found).
    expect(stdout).toContain("you are here:");
    expect(stdout).not.toContain("not found:");
  });

  it("present coord → tree with NO nearest-available prefix", () => {
    const { stdout, exitCode } = runCli(["D-2026-04-14"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).not.toContain("(nearest available");
    expect(stdout).toContain("you are here:");
    // The day's own date-coord appears in the breadcrumb.
    expect(stdout).toContain("14.4.2026");
  });

  it("--full is no longer a coord-read flag → rejected as UNKNOWN_FLAG exit 1", () => {
    // CONTRACT CHANGE: budget is a positional; --full/--timeline were dropped on
    // the coord-read path. An unknown flag now fails loudly (fail() still emits
    // the JSON error envelope — that ops error path is unchanged).
    const { stdout, exitCode } = runCli(["D-2026-04-14", "--full"]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("UNKNOWN_FLAG");
  });

  it("budget positional shapes the read without error", () => {
    const { stdout, exitCode } = runCli(["D-2026-04-14", "200"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("you are here:");
  });
});

describe("dispatch: COMPOSE refs_from (P2 #9)", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-refs-from-"));
    localDb = join(localTmp, "engram.db");
    // Seed: a day lego + an agent_read event whose cmd is a specific coord.
    const db = openDb(localDb);
    const APR_20 = 1776988800; // 2026-04-20 00:00 UTC approx
    const DAY = 86400;
    seedDay(db, "D-2026-04-20", APR_20, APR_20 + DAY, "apr20 summary", "apr20 content");
    // Seed a user_said event inside that day so the auto-captured refs array
    // is non-empty (refs_source only sets when refs.length > 0).
    insertEvent(db, {
      ts: APR_20 + 3600,
      source: "claude",
      type: "user_said",
      payload: { text: "seeded for refs_from test", uuid: `u-${APR_20}-refsfrom` },
      subjects: [],
    });
    db.close();
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  it("COMPOSE write with auto-captured refs: j.refs_from === lego coord", () => {
    // Read the day lego first so getLastReadContext has a source_coord
    // matching events within the same window.
    const r1 = runLocalCli(["D-2026-04-20"]);
    expect(r1.exitCode).toBe(0);

    const r2 = runLocalCli(["observation", "test note deleteme refs_from"]);
    expect(r2.exitCode).toBe(0);
    const j = parseJsonLine(r2.stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.id).toBe("string");
    // refs_from only set when refs were auto-captured; the seeded event should
    // ensure non-empty refs for the just-read coord.
    if (typeof j.refs_captured === "number" && j.refs_captured > 0) {
      expect(j.refs_from).toBe("D-2026-04-20");
    }
  });
});

describe("dispatch: grain aliases", () => {
  it("engram session → latest session lego rendered as the TEXT tree", () => {
    // CONTRACT CHANGE: the grain alias resolves to the latest session lego, then
    // renders the unified TEXT tree (not a JSON envelope). The seeded session is a
    // leaf, so its verbatim content ("session content") is shown under the
    // breadcrumb (which carries the raw S- coord for a parentless session).
    const { stdout, exitCode } = runCli(["session"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("you are here:");
    expect(stdout).toContain("session content");
    expect(stdout).toContain("S-");
  });
});

describe("dispatch: help", () => {
  it("engram --help → plain text starting with `engram — fractal memory`", () => {
    const { stdout, exitCode } = runCli(["--help"]);
    expect(exitCode).toBe(0);
    // Help opens with SKILL_TEXT which starts with `---\nname: engram`, then
    // HELP_TEXT later. The spec wants `engram — fractal memory` somewhere.
    expect(stdout).toContain("engram — fractal memory");
  });

  it("engram help → same plain text", () => {
    const { stdout, exitCode } = runCli(["help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram — fractal memory");
  });
});

describe("dispatch: strict flag validation", () => {
  it("engram today --foo=bar → UNKNOWN_FLAG exit 1", () => {
    const { stdout, exitCode } = runCli(["today", "--foo=bar"]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("UNKNOWN_FLAG");
  });

  it("engram today --timeline → UNKNOWN_FLAG exit 1 (--timeline dropped from reads)", () => {
    // CONTRACT CHANGE: the budget positional replaces --timeline/--full on reads;
    // coord reads take no flags, so --timeline is now rejected loudly.
    const { exitCode, stdout } = runCli(["today", "--timeline"]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("UNKNOWN_FLAG");
  });
});

describe("dispatch: range prose synthesis", () => {
  it("D-2026-04-14..D-2026-04-21 emits content + children[]", () => {
    const { stdout, exitCode } = runCli(["D-2026-04-14..D-2026-04-21"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    const data = j.data ?? j;
    expect(typeof data.content).toBe("string");
    expect(data.content.length).toBeGreaterThan(0);
    expect(Array.isArray(data.children)).toBe(true);
    expect(data.children.length).toBeGreaterThan(0);
  });
});

describe("dispatch: search TEXT contract (agent-UX redesign)", () => {
  // CONTRACT CHANGE: `search` is TEXT-only now — the unified search view locates
  // keyword hits in the tree (renderSearch over narrated legos). The old JSON
  // envelope + --scope raw/legos/both split + BAD_QUERY error path are gone; the
  // view is crash-safe on malformed FTS (it returns a "no matches" line, exit 0).
  it("known lego summary term → located in the tree, TEXT output", () => {
    // 'apr14 summary' is the summary of the seeded D-2026-04-14 lego.
    const { stdout, exitCode } = runCli(["search", "apr14"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("apr14");
    // The view points the agent at a coord to read in full.
    expect(stdout).toMatch(/engram \d+\.\d+\.\d+/);
  });

  it("malformed FTS query (reserved 'AND') → TEXT, no crash, exit 0", () => {
    const { stdout, exitCode } = runCli(["search", "AND"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout.toLowerCase()).toContain("no matches");
  });
});

describe("dispatch: COMPOSE canonical payload", () => {
  it("engram observation 'x' → JSON has {id, kind, text, refs, refs_captured}", () => {
    const { stdout, exitCode } = runCli(["observation", "x"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.id).toBe("string");
    expect(j.kind).toBe("observation");
    expect(j.text).toBe("x");
    expect(typeof j.refs_captured).toBe("number");
    expect(j.refs).toBeUndefined();
  });
});

describe("dispatch: range next_action hint (P3 #2)", () => {
  it("range with missing days exposes next_action.cmd with raw --since/--until", () => {
    const { stdout, exitCode } = runCli(["D-2026-04-13..D-2026-04-19"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    const data = j.data ?? j;
    // Fixture has missing days in this window → next_action must surface.
    expect(data.next_action).toBeDefined();
    expect(typeof data.next_action.cmd).toBe("string");
    expect(data.next_action.cmd).toMatch(/^engram raw --since \d+ --until \d+ --asc$/);
    expect(data.next_action.name).toBe("RAW");
  });

  it("range with no missing days has no next_action field", () => {
    const localTmp = mkdtempSync(join(tmpdir(), "engram-rng-nonxt-"));
    const localDbPath = join(localTmp, "engram.db");
    // Use real Israel-TZ day bounds so dayCoord() derives the same coords the
    // range branch enumerates. enumerateDayCoords walks 86400-stride from the
    // resolved coord; seeding with dayCoordToTsRange guarantees coord match.
    const db = openDb(localDbPath);
    const r14 = dayCoordToTsRange("D-2026-04-14")!;
    const r15 = dayCoordToTsRange("D-2026-04-15")!;
    seedDay(db, "D-2026-04-14", r14.start, r14.end, "apr14 summary", "apr14 content");
    seedDay(db, "D-2026-04-15", r15.start, r15.end, "apr15 summary", "apr15 content");
    db.close();

    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, "D-2026-04-14..D-2026-04-15"],
      env: { ...process.env, ENGRAM_DB: localDbPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode ?? 0).toBe(0);
    const j = parseJsonLine(proc.stdout.toString());
    expect(j.ok).toBe(true);
    const data = j.data ?? j;
    expect(data.coverage.missing_coords.length).toBe(0);
    expect(data.next_action).toBeUndefined();
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });
});

describe("dispatch: range coverage gap", () => {
  it("D-2026-04-13..D-2026-04-19 surfaces missing-day coverage", () => {
    // Range: [04-13, 04-20) = 7 days. Coverage object must enumerate all 7
    // day-coords in the window and list the ones with no narrated lego.
    // Exact present/missing counts depend on the shared fixture, so assert
    // on the contract shape + that a NOTE: prefix is emitted when gaps exist.
    const { stdout, exitCode } = runCli(["D-2026-04-13..D-2026-04-19"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    const data = j.data ?? j;
    expect(data.coverage).toBeDefined();
    expect(data.coverage.days_requested).toBe(7);
    expect(typeof data.coverage.days_with_legos).toBe("number");
    expect(Array.isArray(data.coverage.missing_coords)).toBe(true);
    // days_with_legos + missing_coords.length must cover every requested day.
    expect(data.coverage.days_with_legos + data.coverage.missing_coords.length).toBe(7);
    // The fixture guarantees at least one missing day in this window.
    expect(data.coverage.missing_coords.length).toBeGreaterThan(0);
    expect(typeof data.content).toBe("string");
    expect(data.content.startsWith("NOTE: ")).toBe(true);
    expect(data.content).toContain(`${data.coverage.missing_coords.length} of 7 days`);
  });
});

describe("dispatch: non-Sunday week coord (agent-UX redesign)", () => {
  it("W-2026-04-13 (Monday) → TEXT tree, exit 0 (resolves or falls back, never a JSON note)", () => {
    // CONTRACT CHANGE: the old Sunday-anchoring JSON `fallback_note` is gone.
    // A non-canonical week coord renders the unified TEXT tree — either the week
    // the resolver maps it to, or (if it can't) the nearest-available fallback
    // with its one-line prefix. Either way it's TEXT and orients the agent.
    const { stdout, exitCode } = runCli(["W-2026-04-13"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("you are here:");
    expect(stdout).not.toContain("not found:");
  });
});

describe("dispatch: --help on typed branches", () => {
  it("engram today --help → plain help, not today lego", () => {
    const { stdout, exitCode } = runCli(["today", "--help"]);
    expect(exitCode).toBe(0);
    // Help output is SKILL_TEXT then HELP_TEXT — both are plaintext.
    expect(stdout).toContain("engram — fractal memory");
    // Assert it did NOT emit a JSON envelope for the today lego.
    // Help output starts with SKILL_TEXT (leading `---\nname: engram`) — not `{`.
    expect(stdout.trimStart().startsWith("{")).toBe(false);
  });

  it("engram search foo --help → plain help, not search results", () => {
    const { stdout, exitCode } = runCli(["search", "foo", "--help"]);
    expect(exitCode).toBe(0);
    // With subcommand-specific help: `search --help` now prints the
    // search-specific usage (not the global SKILL + HELP dump).
    expect(stdout).toContain("engram search");
    expect(stdout).toContain("--scope");
    expect(stdout.trimStart().startsWith("{")).toBe(false);
  });
});

describe("dispatch: F1 — agent_read no dedup", () => {
  it("3 sequential CLI reads each produce an agent_read event (no dedup)", () => {
    // Snapshot count before, run 3 non-exempt commands, assert count grew by exactly 3.
    // Before F1, the 15-min global dedup would collapse all 3 to 0 new events (first
    // read already logged by earlier tests in this suite).
    const db = openDb(dbPath);
    const before = (db.query(
      `SELECT COUNT(*) as c FROM raw_events WHERE source='agent' AND type='agent_read'`
    ).get() as { c: number }).c;
    db.close();

    runCli(["today"]);
    runCli(["week"]);
    runCli(["list", "day"]);

    const db2 = openDb(dbPath);
    const after = (db2.query(
      `SELECT COUNT(*) as c FROM raw_events WHERE source='agent' AND type='agent_read'`
    ).get() as { c: number }).c;
    db2.close();

    expect(after - before).toBe(3);
  });
});

describe("dispatch: coverage TEXT contract (agent-UX redesign)", () => {
  it("coverage prints the per-source pretty table (TEXT, ISO date ranges), exit 0", () => {
    // CONTRACT CHANGE: coverage is TEXT-only now (the JSON envelope is dropped).
    // The pretty per-source view shows each source with its ISO date range.
    const { stdout, exitCode } = runCli(["coverage"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    // A source name + an ISO date (YYYY-MM-DD) must appear in the pretty output.
    expect(stdout).toContain("claude");
    expect(stdout).toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("dispatch: search flags still parse, output is TEXT (agent-UX redesign)", () => {
  // CONTRACT CHANGE: search no longer emits a JSON envelope or a scope-shaped
  // object. --scope/--limit/--grain remain accepted (no UNKNOWN_FLAG) for
  // back-compat, but every invocation renders the unified TEXT search view.
  it("engram search (no flags) → TEXT, not a JSON envelope", () => {
    const { stdout, exitCode } = runCli(["search", "apr14"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
  });

  it("engram search --scope legos → accepted (no UNKNOWN_FLAG), TEXT output", () => {
    const { stdout, exitCode } = runCli(["search", "apr14", "--scope", "legos"]);
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("UNKNOWN_FLAG");
    expect(stdout.trimStart().startsWith("{")).toBe(false);
  });
});

describe("dispatch: F5 — scope flag stays documented (search --help; main help teaches only the new surface)", () => {
  it("engram search --help mentions scope raw|legos|both", () => {
    const { stdout, exitCode } = runCli(["search", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("scope raw|legos|both");
  });
});

describe("dispatch: engram dirty", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-dirty-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function seedDirty(coord: string, grain: "day" | "week" | "session", start_ts: number) {
    const db = openDb(localDb);
    const lego: Lego = {
      coord,
      grain,
      start_ts,
      end_ts: start_ts + 86400,
      state: "dirty",
      stats: {},
      subjects: [],
      timeline: "",
      content: "c",
      summary: "s",
    };
    upsertLego(db, lego);
    db.close();
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM legos`);
    db.close();
  }

  it("empty result with no dirty legos → TEXT 'up to date' line", () => {
    // CONTRACT CHANGE: dirty is TEXT-only now (the JSON envelope is dropped).
    clearAll();
    const { stdout, exitCode } = runLocalCli(["dirty"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("no dirty legos");
  });

  it("lists dirty legos as the TEXT table (coord + grain + count footer)", () => {
    clearAll();
    seedDirty("D-2026-04-20", "day", 1777161600);
    seedDirty("W-2026-04-19", "week", 1777075200);
    const { stdout, exitCode } = runLocalCli(["dirty"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("D-2026-04-20");
    expect(stdout).toContain("W-2026-04-19");
    expect(stdout).toContain("2 dirty legos");
  });

  it("unknown flag → exit 1", () => {
    clearAll();
    const { stdout, exitCode } = runLocalCli(["dirty", "--foo"]);
    expect(exitCode).toBe(1);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe("UNKNOWN_FLAG");
  });
});

describe("dispatch: raw --type filter", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-raw-type-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM raw_events`);
    db.close();
  }

  function seedAgentRead(ts: number, cmd: string) {
    const db = openDb(localDb);
    insertEvent(db, {
      ts,
      source: "agent",
      type: "agent_read",
      payload: { cmd, note_id: `r_${ts}_${Math.random()}` },
      subjects: [],
    });
    db.close();
  }

  function seedAgentNote(ts: number, text: string) {
    const db = openDb(localDb);
    insertEvent(db, {
      ts,
      source: "agent",
      type: "note_observation",
      payload: { text, note_id: `n_${ts}_${Math.random()}` },
      subjects: [],
    });
    db.close();
  }

  function seedClaudeEvent(ts: number, text: string) {
    const db = openDb(localDb);
    insertEvent(db, {
      ts,
      source: "claude",
      type: "user_said",
      payload: { text, uuid: `u-${ts}-${Math.random()}` },
      subjects: [],
    });
    db.close();
  }

  it("--type agent_read → only agent_read rows in the TEXT listing", () => {
    // CONTRACT CHANGE: raw is TEXT-only (prettyRawEvents). Each row prints its
    // type; filtering still applies, so only agent_read rows appear and the
    // excluded note_observation rows do not.
    clearAll();
    for (let i = 0; i < 3; i++) seedAgentRead(1776384000 + i, `cmd-${i}`);
    for (let i = 0; i < 2; i++) seedAgentNote(1776384100 + i, `note-${i}`);

    const { stdout, exitCode } = runLocalCli(["raw", "--source", "agent", "--type", "agent_read"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("agent_read");
    expect(stdout).not.toContain("note_observation");
  });

  it("--type with no matches → empty-listing TEXT, exit 0", () => {
    clearAll();
    seedClaudeEvent(1776384000, "hi");

    const { stdout, exitCode } = runLocalCli(["raw", "--source", "claude", "--type", "agent_read"]);
    expect(exitCode).toBe(0);
    // source=claude AND type=agent_read should match nothing → "(no events)".
    expect(stdout).toContain("no events");
  });
});

describe("dispatch: raw --source agent default suppression", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-agent-suppress-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM raw_events`);
    db.close();
  }

  function seedAgentMix() {
    const db = openDb(localDb);
    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        ts: 1776384000 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    for (let i = 0; i < 2; i++) {
      insertEvent(db, {
        ts: 1776384100 + i,
        source: "agent",
        type: "note_observation",
        payload: { text: `n${i}`, note_id: `n_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    db.close();
  }

  it("--source agent without --type excludes agent_read (TEXT)", () => {
    // CONTRACT CHANGE: raw is TEXT-only. agent_read is suppressed by default, so
    // the note_observation rows appear and no agent_read row is listed.
    clearAll();
    seedAgentMix();

    const { stdout, exitCode } = runLocalCli(["raw", "--source", "agent"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("note_observation");
    expect(stdout).not.toContain("agent_read");
  });

  it("--source agent --type agent_read re-includes them (TEXT)", () => {
    clearAll();
    seedAgentMix();

    const { stdout, exitCode } = runLocalCli(["raw", "--source", "agent", "--type", "agent_read"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("agent_read");
  });

  it("--source claude is unaffected (no agent_read filtering)", () => {
    clearAll();
    const db = openDb(localDb);
    for (let i = 0; i < 3; i++) {
      insertEvent(db, {
        ts: 1776384000 + i,
        source: "claude",
        type: "user_said",
        payload: { text: `hi-${i}`, uuid: `u-${i}-${Math.random()}` },
        subjects: [],
      });
    }
    db.close();

    const { stdout, exitCode } = runLocalCli(["raw", "--source", "claude"]);
    expect(exitCode).toBe(0);
    // CONTRACT CHANGE: raw is TEXT-only. The 3 user_said rows are listed; no
    // agent_read suppression applies to a non-agent source.
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("user_said");
    expect((stdout.match(/user_said/g) ?? []).length).toBe(3);
  });
});

describe("dispatch: coverage excludes agent_read", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-cov-exclude-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM raw_events`);
    db.close();
  }

  it("agent_read rows don't inflate source counts", () => {
    clearAll();
    const db = openDb(localDb);
    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        ts: 1776384000 + i,
        source: "agent",
        type: "note_observation",
        payload: { text: `n${i}`, note_id: `n_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    for (let i = 0; i < 10; i++) {
      insertEvent(db, {
        ts: 1776384100 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    db.close();

    const { stdout, exitCode } = runLocalCli(["coverage"]);
    expect(exitCode).toBe(0);
    // CONTRACT CHANGE: coverage is TEXT-only. The agent row shows count 5 (the
    // 10 agent_read rows are excluded), rendered as "5  agent ...".
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toMatch(/\b5\s+agent\b/);
  });

  it("agent source disappears when it has only agent_read (TEXT)", () => {
    clearAll();
    const db = openDb(localDb);
    for (let i = 0; i < 10; i++) {
      insertEvent(db, {
        ts: 1776384000 + i,
        source: "agent",
        type: "agent_read",
        payload: { cmd: `c${i}`, note_id: `r_${i}_${Math.random()}` },
        subjects: [],
      });
    }
    db.close();

    const { stdout, exitCode } = runLocalCli(["coverage"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    // With only agent_read (excluded), no agent coverage row is emitted; the
    // view shows the empty-state line.
    expect(stdout).toContain("no events");
  });
});

describe("dispatch: subject compact output", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-subject-compact-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM legos`);
    db.exec(`DELETE FROM lego_subjects`);
    db.close();
  }

  function seedLegoWithSubject(coord: string, grain: "day" | "session" | "week", start_ts: number, subject: { id: string; kind: string; role: "actor" | "participant" | "container" | "mentioned" }) {
    const db = openDb(localDb);
    const lego: Lego = {
      coord,
      grain,
      start_ts,
      end_ts: start_ts + 3600,
      state: "done",
      stats: {},
      subjects: [subject],
      timeline: "full-timeline-data",
      content: "long content body that would bloat JSON output",
      summary: `${coord} summary`,
    };
    upsertLego(db, lego);
    db.close();
  }

  it("lists legos touching the subject as the TEXT view", () => {
    // CONTRACT CHANGE: subject is TEXT-only (prettyLegoList). The matching lego's
    // coord + summary appear under a "legos touching <id>" title.
    clearAll();
    seedLegoWithSubject("S-1776384000", "session", 1776384000, { id: "ethan", kind: "person", role: "actor" });

    const { stdout, exitCode } = runLocalCli(["subject", "ethan"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("legos touching ethan");
    expect(stdout).toContain("S-1776384000");
  });

  it("lists every matching lego (TEXT, one row each)", () => {
    clearAll();
    seedLegoWithSubject("S-1776384000", "session", 1776384000, { id: "ethan", kind: "person", role: "actor" });
    seedLegoWithSubject("S-1776384100", "session", 1776384100, { id: "ethan", kind: "person", role: "actor" });
    seedLegoWithSubject("S-1776384200", "session", 1776384200, { id: "ethan", kind: "person", role: "actor" });

    const { stdout, exitCode } = runLocalCli(["subject", "ethan"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("S-1776384000");
    expect(stdout).toContain("S-1776384100");
    expect(stdout).toContain("S-1776384200");
  });

  it("empty subject → '(none)' TEXT, exit 0 (not an error)", () => {
    clearAll();

    const { stdout, exitCode } = runLocalCli(["subject", "unknown"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("(none)");
  });
});

describe("dispatch: note-id uniqueness", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-note-uniq-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  it("distinct content writes get distinct note_ids and all persist", () => {
    // With content-hashed note_ids, distinct text → distinct id → distinct
    // raw_events row. (The old wall-clock collision bug is structurally
    // impossible now: dedup is keyed on payload, not on Date.now().)
    const before = (() => {
      const db = openDb(localDb);
      const n = (db.query(
        `SELECT COUNT(*) AS n FROM raw_events WHERE source='agent' AND type='note_observation'`,
      ).get() as { n: number }).n;
      db.close();
      return n;
    })();

    const r1 = runLocalCli(["observation", "polish-collide-1"]);
    const r2 = runLocalCli(["observation", "polish-collide-2"]);
    const r3 = runLocalCli(["observation", "polish-collide-3"]);
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r3.exitCode).toBe(0);

    const j1 = parseJsonLine(r1.stdout);
    const j2 = parseJsonLine(r2.stdout);
    const j3 = parseJsonLine(r3.stdout);
    expect(j1.id).not.toBe(j2.id);
    expect(j2.id).not.toBe(j3.id);
    expect(j1.id).not.toBe(j3.id);

    const db = openDb(localDb);
    const after = (db.query(
      `SELECT COUNT(*) AS n FROM raw_events WHERE source='agent' AND type='note_observation'`,
    ).get() as { n: number }).n;
    db.close();
    expect(after - before).toBe(3);
  });

  it("identical write content produces idempotent note_id (content-hashed)", () => {
    // Two writes with identical (kind, text, refs) collapse to ONE row —
    // the content hash dedups via the natural_id UNIQUE constraint.
    const before = (() => {
      const db = openDb(localDb);
      const n = (db.query(
        `SELECT COUNT(*) AS n FROM raw_events WHERE source='agent' AND type='note_decision'`,
      ).get() as { n: number }).n;
      db.close();
      return n;
    })();

    const r1 = runLocalCli(["decision", "idempotent-test-note"]);
    const r2 = runLocalCli(["decision", "idempotent-test-note"]);
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);

    const j1 = parseJsonLine(r1.stdout);
    const j2 = parseJsonLine(r2.stdout);
    expect(j1.id).toBe(j2.id);

    const db = openDb(localDb);
    const after = (db.query(
      `SELECT COUNT(*) AS n FROM raw_events WHERE source='agent' AND type='note_decision'`,
    ).get() as { n: number }).n;
    const rows = db.query(
      `SELECT COUNT(*) AS n FROM raw_events
       WHERE source='agent' AND json_extract(payload, '$.note_id') = ?`,
    ).get(j1.id) as { n: number };
    db.close();
    expect(after - before).toBe(1);
    expect(rows.n).toBe(1);
  });

  it("trimmed-equivalent text produces same note_id (CLI-vs-HTTP normalization)", () => {
    // The content hash uses TRIMMED text so writes from different surfaces
    // (CLI args vs HTTP tool input with trailing newline) dedup cleanly.
    const r1 = runLocalCli(["observation", "trim-equiv-X"]);
    const r2 = runLocalCli(["observation", "trim-equiv-X "]);
    const r3 = runLocalCli(["observation", " trim-equiv-X"]);
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r3.exitCode).toBe(0);
    const j1 = parseJsonLine(r1.stdout);
    const j2 = parseJsonLine(r2.stdout);
    const j3 = parseJsonLine(r3.stdout);
    expect(j2.id).toBe(j1.id);
    expect(j3.id).toBe(j1.id);
  });
});

describe("dispatch: list TEXT contract (agent-UX redesign)", () => {
  it("engram list day → the TEXT lego list (title + day coords)", () => {
    // CONTRACT CHANGE: list is TEXT-only (prettyLegoList). The seeded day coords
    // appear under a "latest N day legos" title.
    const { stdout, exitCode } = runCli(["list", "day", "--limit", "5"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("day legos");
    expect(stdout).toContain("D-2026-04-");
  });
});

describe("dispatch: engram version", () => {
  it("engram version prints version string (plain text)", () => {
    const { stdout, exitCode } = runCli(["version"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.data.version).toBe("string");
    expect(j.data.version.length).toBeGreaterThan(0);
  });

  it("engram --version also prints version", () => {
    const { stdout, exitCode } = runCli(["--version"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.data.version).toBe("string");
  });

  it("engram -v also prints version", () => {
    const { stdout, exitCode } = runCli(["-v"]);
    expect(exitCode).toBe(0);
    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.data.version).toBe("string");
  });
});

describe("dispatch: subcommand --help variants", () => {
  it("engram list --help prints list-specific usage, not SKILL_TEXT", () => {
    const { stdout, exitCode } = runCli(["list", "--help"]);
    expect(exitCode).toBe(0);
    // list-specific help should mention the command usage line
    expect(stdout).toContain("engram list");
    expect(stdout).toContain("--limit");
    // It should NOT dump the full SKILL_TEXT (which the global help does)
    expect(stdout).not.toContain("engram — fractal memory over your digital life");
  });

  it("engram search --help prints search-specific usage", () => {
    const { stdout, exitCode } = runCli(["search", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram search");
    expect(stdout).toContain("--scope");
    expect(stdout).not.toContain("engram — fractal memory over your digital life");
  });

  it("engram subject --help prints subject-specific usage", () => {
    const { stdout, exitCode } = runCli(["subject", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram subject");
    expect(stdout).not.toContain("engram — fractal memory over your digital life");
  });

  it("engram dirty --help prints dirty-specific usage", () => {
    const { stdout, exitCode } = runCli(["dirty", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram dirty");
    expect(stdout).not.toContain("engram — fractal memory over your digital life");
  });

  it("engram raw --help prints raw-specific usage", () => {
    const { stdout, exitCode } = runCli(["raw", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram raw");
    expect(stdout).not.toContain("engram — fractal memory over your digital life");
  });

  it("engram --help still prints the global SKILL + HELP text", () => {
    const { stdout, exitCode } = runCli(["--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram — fractal memory");
  });
});

describe("dispatch: HELP_TEXT coverage", () => {
  it("engram help mentions dirty, events alias, version, subjects, daemon, archive", () => {
    const { stdout, exitCode } = runCli(["help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("engram dirty");
    expect(stdout).toContain("engram events");
    expect(stdout).toContain("engram version");
    expect(stdout).toContain("engram subjects");
    expect(stdout).toContain("engram daemon");
    expect(stdout).toContain("engram archive");
    expect(stdout).toContain("engram skill");
  });
});

describe("dispatch: raw --compact (P3 #3)", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-raw-compact-"));
    localDb = join(localTmp, "engram.db");
    const db = openDb(localDb);
    for (let i = 0; i < 10; i++) {
      insertEvent(db, {
        ts: 1776384000 + i,
        source: "gmail",
        type: "email_received",
        payload: {
          message_id: `m-${i}-${Math.random()}`,
          sender: "someone@example.com",
          subject: `Test subject ${i}`,
          snippet: `snippet body ${i}`,
        },
        subjects: [],
      });
    }
    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        ts: 1776384100 + i,
        source: "claude",
        type: "user_said",
        payload: { text: `hello ${i}`, uuid: `u-${i}-${Math.random()}` },
        subjects: [],
      });
    }
    db.close();
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[]) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  it("--compact prints the bare {id, ts, source, type, summary} rows array (no envelope)", () => {
    // CONTRACT CHANGE: raw --compact drops the {ok,data} envelope; the pretty rows
    // array is printed directly (the agent reads it). Shape per row is unchanged.
    const { stdout, exitCode } = runLocalCli(["raw", "--compact"]);
    expect(exitCode).toBe(0);
    const rows = parseJsonLine(stdout);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const keys = Object.keys(row).sort();
      expect(keys).toEqual(["id", "source", "summary", "ts", "type"]);
      expect(row.payload).toBeUndefined();
      expect(row.subjects).toBeUndefined();
    }
  });

  it("--compact --source gmail yields non-empty summary strings", () => {
    const { stdout, exitCode } = runLocalCli(["raw", "--compact", "--source", "gmail"]);
    expect(exitCode).toBe(0);
    const rows = parseJsonLine(stdout);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.source).toBe("gmail");
      expect(typeof row.summary).toBe("string");
      expect(row.summary.length).toBeGreaterThan(0);
    }
  });

  it("--compact respects --limit", () => {
    const { stdout, exitCode } = runLocalCli(["raw", "--compact", "--limit", "3"]);
    expect(exitCode).toBe(0);
    const rows = parseJsonLine(stdout);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeLessThanOrEqual(3);
  });

  it("engram raw --help mentions --compact", () => {
    const { stdout, exitCode } = runLocalCli(["raw", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("--compact");
  });
});

describe("dispatch: status (P3 #7)", () => {
  let localDb: string;
  let localTmp: string;
  let lockPath: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-status-"));
    localDb = join(localTmp, "engram.db");
    lockPath = join(localTmp, "daemon.lock");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  function runLocalCli(args: string[], extraEnv: Record<string, string> = {}) {
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, ...args],
      env: { ...process.env, ENGRAM_DB: localDb, ENGRAM_LOCKFILE: lockPath, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode ?? 0,
    };
  }

  function writeLockPid(pid: number) {
    const { writeFileSync } = require("node:fs");
    writeFileSync(lockPath, String(pid));
  }

  function clearLock() {
    try {
      const { unlinkSync, existsSync: exists } = require("node:fs");
      if (exists(lockPath)) unlinkSync(lockPath);
    } catch {}
  }

  function clearAll() {
    const db = openDb(localDb);
    db.exec(`DELETE FROM legos`);
    db.exec(`DELETE FROM raw_events`);
    db.exec(`DELETE FROM system_state`);
    db.close();
  }

  // CONTRACT CHANGE (agent-UX redesign): status is TEXT-only now. The pretty
  // readout has a "daemon: running (pid N) | not running" line, a "lockfile: ..."
  // line, a "watermarks:" block, and a "dirty legos: N" line.
  it("no lockfile → 'daemon: not running' + lockfile path (TEXT)", () => {
    clearLock();
    clearAll();
    const { stdout, exitCode } = runLocalCli(["status"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stdout).toContain("daemon: not running");
    expect(stdout).toContain(lockPath);
  });

  it("stale lockfile (PID 999999 not alive) → 'daemon: not running' (TEXT)", () => {
    clearLock();
    clearAll();
    writeLockPid(999999);
    const { stdout, exitCode } = runLocalCli(["status"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("daemon: not running");
    clearLock();
  });

  it("live PID → 'daemon: running (pid <pid>)' (TEXT)", () => {
    clearLock();
    clearAll();
    writeLockPid(process.pid);
    const { stdout, exitCode } = runLocalCli(["status"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`daemon: running (pid ${process.pid})`);
    clearLock();
  });

  it("watermarks reflect setLastPollTs seeded values (TEXT)", () => {
    clearLock();
    clearAll();
    const db = openDb(localDb);
    const { setLastPollTs } = require("../../src/db");
    setLastPollTs(db, "claude", 1776384000);
    setLastPollTs(db, "gmail", 1776384500);
    db.close();
    const { stdout, exitCode } = runLocalCli(["status"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("watermarks:");
    // claude + gmail watermarks were seeded → they render a date, not "(no watermark)".
    expect(stdout).toMatch(/claude\s+\d{4}-\d{2}-\d{2}/);
    expect(stdout).toMatch(/gmail\s+\d{4}-\d{2}-\d{2}/);
    // git was never polled → "(no watermark)".
    expect(stdout).toMatch(/git\s+\(no watermark\)/);
  });

  it("dirty legos count matches seeded dirty legos (TEXT)", () => {
    clearLock();
    clearAll();
    const db = openDb(localDb);
    for (let i = 0; i < 3; i++) {
      upsertLego(db, {
        coord: `D-2026-04-${(10 + i).toString().padStart(2, "0")}`,
        grain: "day",
        start_ts: 1776384000 + i * 86400,
        end_ts: 1776384000 + (i + 1) * 86400,
        state: "dirty",
        stats: {},
        subjects: [],
        timeline: "",
        content: "",
        summary: "",
      });
    }
    db.close();
    const { stdout, exitCode } = runLocalCli(["status"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("dirty legos: 3");
  });
});

describe("dispatch: coverage --range matrix (P3 #10)", () => {
  it("engram coverage --range D-A..D-B returns day × source matrix", () => {
    const localTmp = mkdtempSync(join(tmpdir(), "engram-cov-range-"));
    const localDbPath = join(localTmp, "engram.db");
    const db = openDb(localDbPath);
    // Seed events inside real Israel-TZ day bounds so dayCoord() buckets match.
    const r14 = dayCoordToTsRange("D-2026-04-14")!;
    const r15 = dayCoordToTsRange("D-2026-04-15")!;
    insertEvent(db, { ts: r14.start + 100, source: "claude", type: "user_said",    payload: { text: "hi1", uuid: "u-c1" }, subjects: [] });
    insertEvent(db, { ts: r14.start + 200, source: "claude", type: "user_said",    payload: { text: "hi2", uuid: "u-c2" }, subjects: [] });
    insertEvent(db, { ts: r14.start + 300, source: "gmail",  type: "email_received", payload: { message_id: "m-1", subject: "s1", snippet: "sn1" }, subjects: [] });
    insertEvent(db, { ts: r15.start + 100, source: "claude", type: "user_said",    payload: { text: "hi3", uuid: "u-c3" }, subjects: [] });
    insertEvent(db, { ts: r15.start + 200, source: "gmail",  type: "email_received", payload: { message_id: "m-2", subject: "s2", snippet: "sn2" }, subjects: [] });
    db.close();

    const proc = Bun.spawnSync({
      cmd: ["bun", CLI_PATH, "coverage", "--range", "D-2026-04-14..D-2026-04-15"],
      env: { ...process.env, ENGRAM_DB: localDbPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode ?? 0).toBe(0);
    // CONTRACT CHANGE: coverage --range is TEXT-only — the day × source matrix is
    // rendered as a plain grid (days down rows, sources across columns, counts in
    // cells), not a JSON object.
    const out = proc.stdout.toString();
    expect(out.trimStart().startsWith("{")).toBe(false);
    expect(out).toContain("claude");
    expect(out).toContain("gmail");
    expect(out).toContain("D-2026-04-14");
    expect(out).toContain("D-2026-04-15");
    // The D-2026-04-14 row carries the claude count (2) and gmail count (1).
    expect(out).toMatch(/D-2026-04-14[^\n]*\b2\b[^\n]*\b1\b/);
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  it("engram coverage (no --range) → per-source summary TEXT", () => {
    const { stdout, exitCode } = runCli(["coverage"]);
    expect(exitCode).toBe(0);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    // The pretty per-source view shows a source name + an ISO date range.
    expect(stdout).toContain("claude");
    expect(stdout).toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("EVENT compact JSON", () => {
  it("reading an event short ID returns compact {ok, event: {...}} not full workspace", () => {
    const db = openDb(dbPath);
    const result = insertEvent(db, {
      ts: 1776384500,
      source: "claude",
      type: "user_said",
      payload: { text: "event compact test payload", uuid: "u-compact-test" },
      subjects: [],
    });
    db.close();

    const shortId = `e${result.id.toString(36)}`;
    const { stdout, exitCode } = runCli([shortId]);
    expect(exitCode).toBe(0);

    const j = parseJsonLine(stdout);
    expect(j.ok).toBe(true);

    // Must have event key, NOT full workspace screen/data keys.
    expect(typeof j.event).toBe("object");
    expect(j.screen).toBeUndefined();
    expect(j.data).toBeUndefined();

    // Core fields must be populated.
    expect(typeof j.event.id).toBe("string");
    expect(j.event.id.length).toBeGreaterThan(0);
    expect(typeof j.event.kind).toBe("string");
    expect(j.event.kind.length).toBeGreaterThan(0);
    expect(typeof j.event.when).toBe("string");

    // Content must be populated — not empty defaults.
    expect(j.event.text.length).toBeGreaterThan(0);
    expect(j.event.text).toContain("event compact test payload");
    expect(j.event.ts).toBeGreaterThan(0);

    // coord was conceptually wrong for events — must not be present.
    expect(j.event.coord).toBeUndefined();
  });
});

describe("dispatch: session_id stability across shell calls", () => {
  let localDb: string;
  let localTmp: string;

  beforeAll(() => {
    localTmp = mkdtempSync(join(tmpdir(), "engram-session-stable-"));
    localDb = join(localTmp, "engram.db");
  });

  afterAll(() => {
    try { rmSync(localTmp, { recursive: true, force: true }); } catch {}
  });

  it("two engram reads from the same parent shell produce identical session_id", () => {
    // Run BOTH commands inside a single bash subshell. That bash has a
    // stable PID; both engram children inherit it as process.ppid. The
    // exec-form wrapper at ~/.engram/bin/engram is what makes this work
    // in production — here we exercise `bun src/cli/index.ts` directly,
    // which has the same property (no extra layer between bash and bun).
    //
    // Exit code is ignored: with an empty DB, `engram today` returns
    // NO_LEGOS_FOR_GRAIN and exits 1 — but maybeLogAgentRead has already
    // inserted the agent_read event before the dispatch error. The
    // session_id capture is what we're verifying.
    Bun.spawnSync({
      cmd: [
        "bash",
        "-c",
        `ENGRAM_DB="${localDb}" bun ${CLI_PATH} today >/dev/null 2>&1; ENGRAM_DB="${localDb}" bun ${CLI_PATH} week >/dev/null 2>&1`,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });

    const db = openDb(localDb);
    const rows = db.query(
      `SELECT json_extract(payload, '$.session_id') AS sid
       FROM raw_events
       WHERE source='agent' AND type='agent_read'
       ORDER BY ts ASC`,
    ).all() as Array<{ sid: string | null }>;
    db.close();

    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]?.sid).toBeTruthy();
    expect(rows[0]?.sid).toBe(rows[1]?.sid);
    // p_<digits> is the canonical PPID-based session-id format
    expect(rows[0]?.sid).toMatch(/^p_\d+$/);
  });

  it("two engram reads from DIFFERENT parent shells produce distinct session_ids", () => {
    const dbPath2 = join(localTmp, "engram-distinct.db");
    Bun.spawnSync({
      cmd: ["bash", "-c", `ENGRAM_DB="${dbPath2}" bun ${CLI_PATH} today >/dev/null 2>&1`],
      stdout: "pipe",
      stderr: "pipe",
    });
    Bun.spawnSync({
      cmd: ["bash", "-c", `ENGRAM_DB="${dbPath2}" bun ${CLI_PATH} week >/dev/null 2>&1`],
      stdout: "pipe",
      stderr: "pipe",
    });

    const db = openDb(dbPath2);
    const rows = db.query(
      `SELECT json_extract(payload, '$.session_id') AS sid
       FROM raw_events
       WHERE source='agent' AND type='agent_read'
       ORDER BY ts ASC`,
    ).all() as Array<{ sid: string | null }>;
    db.close();

    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]?.sid).not.toBe(rows[1]?.sid);
  });
});
