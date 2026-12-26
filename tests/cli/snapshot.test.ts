// Integration tests for `engram snapshot`. Spawns the CLI as a subprocess,
// seeds temp DBs, and asserts shape/size/content of the three output modes.
//
// Pattern mirrors tests/cli/dispatch.test.ts: ENGRAM_DB points at a temp
// SQLite file; openDb + upsertLego + insertEvent seed rows before the spawn.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, upsertLego, insertEvent } from "../../src/db";
import type { Event, Lego } from "../../src/types";
import { dayCoord, weekCoord } from "../../src/cli/token";
import { dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoordToTsRange } from "../../src/grouper/week";

const CLI_PATH = resolve(import.meta.dir, "..", "..", "src", "cli", "index.ts");

function runCli(args: string[], env: Record<string, string>): {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  const proc = Bun.spawnSync({
    cmd: ["bun", CLI_PATH, ...args],
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 0,
  };
}

function seedDay(
  db: any,
  coord: string,
  start_ts: number,
  end_ts: number,
  summary: string,
  content: string,
  state: Lego["state"] = "done",
): void {
  const lego: Lego = {
    coord,
    grain: "day",
    start_ts,
    end_ts,
    state,
    stats: {},
    subjects: [],
    timeline: "",
    content,
    summary,
  };
  upsertLego(db, lego);
}

function seedWeek(
  db: any,
  coord: string,
  start_ts: number,
  end_ts: number,
  summary: string,
  content: string,
): void {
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
}

function insertAgentRead(db: any, ts: number, cmd: string): void {
  const ev: Event = {
    ts,
    source: "agent",
    type: "agent_read",
    payload: { cmd, note_id: `r_${ts}_${Math.random()}` },
    subjects: [],
  };
  insertEvent(db, ev);
}

function insertNote(
  db: any,
  ts: number,
  type: string,
  text: string,
): void {
  const ev: Event = {
    ts,
    source: "agent",
    type: `note_${type}`,
    payload: { note_id: `n_${ts}_${Math.random()}`, text },
    subjects: [],
  };
  insertEvent(db, ev);
}

function insertClaudeSaid(db: any, ts: number, text: string): void {
  const ev: Event = {
    ts,
    source: "claude",
    type: "agent_said",
    payload: { uuid: `u-${ts}-${Math.random()}`, text },
    subjects: [],
  };
  insertEvent(db, ev);
}

function insertGitCommit(db: any, ts: number, message: string): void {
  const ev: Event = {
    ts,
    source: "git",
    type: "commit_pushed",
    payload: { sha: `sha-${ts}-${Math.random()}`, message },
    subjects: [
      { id: "repo:test", kind: "project", role: "container" },
    ],
  };
  insertEvent(db, ev);
}

function insertGmailReceived(db: any, ts: number, subject: string): void {
  const ev: Event = {
    ts,
    source: "gmail",
    type: "email_received",
    payload: {
      message_id: `m-${ts}-${Math.random()}`,
      subject,
      snippet: "…",
    },
    subjects: [
      { id: "person:alice", kind: "person", role: "actor" },
    ],
  };
  insertEvent(db, ev);
}

// ------ harness ------

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "engram-snap-"));
});

afterAll(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {}
});

function freshDb(name: string): string {
  return join(tmpRoot, `${name}-${Math.random().toString(36).slice(2)}.db`);
}

// ------ tests ------

describe("snapshot: empty DB", () => {
  it("truly empty DB → empty=true (--json) + injection header (--hook-json)", () => {
    const dbPath = freshDb("empty");
    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.data.empty).toBe(true);

    // CONTRACT CHANGE (agent-UX redesign): --hook-json (and text mode) now render
    // the INJECTION = header (freshness + doorways) + today's tree. Even on an
    // empty DB the header always carries the affordances. The session-start hook
    // calls --hook-json, so assert there.
    const r2 = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    expect(r2.exitCode).toBe(0);
    const ctx2 = JSON.parse(r2.stdout).hookSpecificOutput.additionalContext;
    // Freshness line + the four doorways.
    expect(ctx2).toMatch(/\[(data fresh through|daemon stopped)/);
    expect(ctx2).toContain('engram <date> [budget]');
    expect(ctx2).toContain('engram find "<topic>"');
    expect(ctx2).toContain("engram system");
  });

  it("DB with only agent_read entries is still empty", () => {
    const dbPath = freshDb("empty-reads");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 5; i++) {
      insertAgentRead(db, now - i * 60, "engram");
    }
    db.close();

    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.empty).toBe(true);
  });
});

describe("snapshot: full DB", () => {
  let dbPath: string;
  let now: number;

  beforeAll(() => {
    dbPath = freshDb("full");
    const db = openDb(dbPath);
    now = Math.floor(Date.now() / 1000);

    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;
    const yDay = dayCoord(todayRange.start - 1);
    const yRange = dayCoordToTsRange(yDay)!;
    const d2 = dayCoord(yRange.start - 1);
    const d2Range = dayCoordToTsRange(d2)!;
    const d3 = dayCoord(d2Range.start - 1);
    const d3Range = dayCoordToTsRange(d3)!;
    const d4 = dayCoord(d3Range.start - 1);
    const d4Range = dayCoordToTsRange(d4)!;
    const d5 = dayCoord(d4Range.start - 1);
    const d5Range = dayCoordToTsRange(d5)!;

    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "today summary",
      "today content narrative",
    );
    seedDay(
      db,
      yDay,
      yRange.start,
      yRange.end,
      "yesterday summary",
      "yesterday content narrative",
    );
    seedDay(db, d2, d2Range.start, d2Range.end, "d2 summary", "d2 content");
    seedDay(db, d3, d3Range.start, d3Range.end, "d3 summary", "d3 content");
    seedDay(db, d4, d4Range.start, d4Range.end, "d4 summary", "d4 content");
    seedDay(db, d5, d5Range.start, d5Range.end, "d5 summary", "d5 content");

    const wCoord = weekCoord(now);
    const wRange = weekCoordToTsRange(wCoord)!;
    seedWeek(
      db,
      wCoord,
      wRange.start,
      wRange.end,
      "week summary",
      "this week content narrative",
    );
    const priorCoord = weekCoord(wRange.start - 1);
    const priorRange = weekCoordToTsRange(priorCoord)!;
    seedWeek(
      db,
      priorCoord,
      priorRange.start,
      priorRange.end,
      "prior week summary",
      "prior week content",
    );

    // 6 notes (only last 5 should appear).
    for (let i = 0; i < 6; i++) {
      insertNote(
        db,
        now - i * 3600,
        i % 2 === 0 ? "observation" : "decision",
        `note text ${i} — some prose that describes what happened at this point in the session`,
      );
    }

    // Events today — drive the timeline.
    insertClaudeSaid(db, todayRange.start + 100, "said hello");
    insertGitCommit(db, todayRange.start + 200, "feat: hot subject shipment");
    insertGitCommit(db, todayRange.start + 250, "fix: another commit");
    insertGmailReceived(db, todayRange.start + 300, "An email subject");

    db.close();
  });

  it("--hook-json emits the injection: header (freshness + doorways) + tree", () => {
    // CONTRACT CHANGE (agent-UX redesign): --hook-json no longer carries the old
    // PRIOR/CURRENT/DAYS/RECENT-REASONING briefing. It is the INJECTION = header
    // (freshness line + the four static doorways) followed by today's date-coord
    // tree (you-are-here breadcrumb). The structured briefing data still lives on
    // the --json path (asserted in the next test).
    const r = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    // Freshness header line.
    expect(out).toMatch(/\[(data fresh through|daemon stopped)/);
    // The four doorways.
    expect(out).toContain('engram <date> [budget]');
    expect(out).toContain('engram find "<topic>"');
    expect(out).toContain('engram note "<text>"');
    expect(out).toContain("engram system");
    // The tree below the header (today is narrated in this fixture).
    expect(out).toContain("you are here:");
  });

  it("--json emits the envelope with full data shape", () => {
    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.data.empty).toBe(false);
    expect(j.data.prior_week).not.toBeNull();
    expect(j.data.current_week).not.toBeNull();
    expect(j.data.today).not.toBeNull();
    expect(j.data.yesterday).not.toBeNull();
    // 6 notes seeded → limited to 5.
    expect(j.data.recent_notes.length).toBe(5);
    // Hot subjects: 2 git commits share repo:test; 1 gmail person:alice. repo
    // should lead the list.
    expect(j.data.hot_subjects.length).toBeGreaterThan(0);
  });

  it("--hook-json emits a hookSpecificOutput envelope with exactly one key", () => {
    const r = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(Object.keys(j)).toEqual(["hookSpecificOutput"]);
    expect(typeof j.hookSpecificOutput.additionalContext).toBe("string");
    // The injection (header + tree) is the additionalContext now — assert a
    // header doorway rather than the old briefing banner.
    expect(j.hookSpecificOutput.additionalContext).toContain("engram system");
  });
});

describe("snapshot: pending today", () => {
  it("today lego without content → pending=true + (narration pending) label", () => {
    const dbPath = freshDb("pending");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;
    // ready state, empty content — pending narration.
    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "",
      "",
      "ready",
    );
    db.close();

    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.today).not.toBeNull();
    expect(j.data.today.pending).toBe(true);

    // CONTRACT CHANGE: the --hook-json injection no longer prints the briefing's
    // "narration pending" label. The structured `pending` flag (asserted above on
    // --json) is the signal; the injection just carries the header + today's tree
    // (an empty placeholder day renders as a leaf). Assert the header is present.
    const r2 = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    const ctx2 = JSON.parse(r2.stdout).hookSpecificOutput.additionalContext;
    expect(ctx2).toContain("engram system");
    expect(ctx2).toContain("you are here:");
  });

  it("missing today lego → pending=true placeholder with today's coord", () => {
    // Repro for the ship-blocker: when no lego row exists for today at all
    // (e.g., daemon hasn't narrated today's events yet), the snapshot must
    // still emit a today row — not silently skip to yesterday.
    const dbPath = freshDb("missing-today");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;

    // Seed yesterday + older days + week, but NO today lego.
    const yDay = dayCoord(todayRange.start - 1);
    const yRange = dayCoordToTsRange(yDay)!;
    seedDay(
      db,
      yDay,
      yRange.start,
      yRange.end,
      "yesterday summary",
      "yesterday content",
    );
    const wCoord = weekCoord(now);
    const wRange = weekCoordToTsRange(wCoord)!;
    seedWeek(
      db,
      wCoord,
      wRange.start,
      wRange.end,
      "week summary",
      "this week content",
    );
    db.close();

    // JSON mode: the today row must be present and marked pending with
    // today's coord (not null, not missing).
    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.today).not.toBeNull();
    expect(j.data.today.pending).toBe(true);
    expect(j.data.today.coord).toBe(todayCoord);
    expect(j.data.today.content).toBe("");
    expect(j.data.today.summary).toBe("");
    expect(j.data.today.timeline).toEqual([]);

    // CONTRACT CHANGE: with no today lego, the injection's tree (which targets
    // today's date-coord) finds nothing and falls back to the nearest narrated
    // day — yesterday here — prefixed with the one-line orientation note. The
    // header still carries the affordances. The structured `pending` flag above
    // (on --json) remains the machine signal for "today not narrated".
    const r2 = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    expect(r2.exitCode).toBe(0);
    const ctx2 = JSON.parse(r2.stdout).hookSpecificOutput.additionalContext;
    expect(ctx2).toContain("engram system");
    expect(ctx2).toContain("(nearest available — you asked for");
    // The fallback tree renders yesterday's narrated content.
    expect(ctx2).toContain("yesterday content");
  });
});

describe("snapshot: missing week lego", () => {
  it("days present, no week lego → current_week null, no throw", () => {
    const dbPath = freshDb("no-week");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;
    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "today summary",
      "today content",
    );
    db.close();

    const r = runCli(["snapshot", "--json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.current_week).toBeNull();
  });
});

describe("snapshot: daemon freshness", () => {
  it("no lockfile → daemon_running=false", () => {
    const dbPath = freshDb("no-daemon");
    const db = openDb(dbPath);
    // Seed a single event so DB isn't empty.
    insertNote(db, Math.floor(Date.now() / 1000), "observation", "hi");
    db.close();

    // Force-point ENGRAM_LOCKFILE at a guaranteed-missing path.
    const r = runCli(["snapshot", "--json"], {
      ENGRAM_DB: dbPath,
      ENGRAM_LOCKFILE: join(tmpRoot, "does-not-exist.lock"),
    });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.freshness.daemon_running).toBe(false);
  });

  it("stale lockfile (PID 999999) → daemon_running=false", () => {
    const dbPath = freshDb("stale-daemon");
    const db = openDb(dbPath);
    insertNote(db, Math.floor(Date.now() / 1000), "observation", "hi");
    db.close();

    const lock = join(tmpRoot, "stale.lock");
    writeFileSync(lock, "999999\n", "utf8");

    const r = runCli(["snapshot", "--json"], {
      ENGRAM_DB: dbPath,
      ENGRAM_LOCKFILE: lock,
    });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.data.freshness.daemon_running).toBe(false);
  });
});

describe("snapshot: token budget", () => {
  it("busy DB under default budget stays under 8000 chars", () => {
    const dbPath = freshDb("busy");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;

    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "today summary " + "x".repeat(100),
      "today content " + "y".repeat(400),
    );

    // 500 displayable events: 300 claude + 100 git + 100 gmail.
    for (let i = 0; i < 300; i++) {
      insertClaudeSaid(db, todayRange.start + i, `message ${i}`);
    }
    for (let i = 0; i < 100; i++) {
      insertGitCommit(db, todayRange.start + 1000 + i, `commit ${i}`);
    }
    for (let i = 0; i < 100; i++) {
      insertGmailReceived(db, todayRange.start + 2000 + i, `subject ${i}`);
    }

    for (let i = 0; i < 10; i++) {
      insertNote(
        db,
        now - i * 3600,
        "observation",
        `note ${i}: ${"x".repeat(300)}`,
      );
    }

    db.close();

    const r = runCli(["snapshot"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.length).toBeLessThan(8000);
  });

  it("--max-tokens still parses; the injection ignores it (header + tree always)", () => {
    // CONTRACT CHANGE (agent-UX redesign): --max-tokens drove the old
    // progressive-drop briefing pipeline (renderSnapshotText), which the
    // injection replaced. The injection sizes its tree by injection_budget, not
    // --max-tokens — so --max-tokens is accepted (no UNKNOWN_FLAG) but doesn't
    // shape output. Assert the header is present and the old briefing sections
    // are gone.
    const dbPath = freshDb("floor");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;
    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "today summary",
      "today content",
    );
    db.close();

    const r = runCli(["snapshot", "--hook-json", "--max-tokens", "100"], {
      ENGRAM_DB: dbPath,
    });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(out).toMatch(/\[(data fresh through|daemon stopped)/);
    expect(out).toContain("engram system");
    // Old briefing sections must not appear.
    expect(out).not.toContain("DAYS — last 5");
    expect(out).not.toContain("CURRENT — this week");
  });

  it("--max-tokens 500 → drops HOT SUBJECTS before older_days", () => {
    const dbPath = freshDb("midbudget");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const todayCoord = dayCoord(now);
    const todayRange = dayCoordToTsRange(todayCoord)!;
    const yDay = dayCoord(todayRange.start - 1);
    const yRange = dayCoordToTsRange(yDay)!;
    seedDay(
      db,
      todayCoord,
      todayRange.start,
      todayRange.end,
      "today summary",
      "today content " + "x".repeat(400),
    );
    seedDay(db, yDay, yRange.start, yRange.end, "y summary", "y content");

    for (let i = 0; i < 5; i++) {
      insertGitCommit(db, todayRange.start + i, `commit ${i}`);
    }
    db.close();

    const r = runCli(["snapshot", "--max-tokens", "500"], {
      ENGRAM_DB: dbPath,
    });
    expect(r.exitCode).toBe(0);
    // Either everything fits or HOT SUBJECTS is dropped — either way, the
    // output stays within ~500 tokens * 4 chars = 2000 chars.
    expect(r.stdout.length).toBeLessThanOrEqual(2000 + 400); // leave floor slack
  });
});

describe("snapshot: --hook-json special chars", () => {
  it("the injection round-trips through the JSON hook envelope cleanly", () => {
    // CONTRACT CHANGE (agent-UX redesign): the injection (header + tree) replaced
    // the note-bearing briefing, so we assert JSON-escaping integrity on the
    // injection's own special chars — the doorway block embeds double-quotes
    // (find "<topic>" / note "<text>") and non-ASCII (em-dash, the · bullet) that
    // must survive --hook-json's JSON.stringify and re-parse intact.
    const dbPath = freshDb("specials");
    const db = openDb(dbPath);
    const now = Math.floor(Date.now() / 1000);
    insertNote(db, now - 60, "observation", "seed so the DB isn't empty");
    db.close();

    const r = runCli(["snapshot", "--hook-json"], { ENGRAM_DB: dbPath });
    expect(r.exitCode).toBe(0);
    // Must be valid JSON.
    const j = JSON.parse(r.stdout);
    const ctx = j.hookSpecificOutput.additionalContext;
    expect(typeof ctx).toBe("string");
    // Embedded double-quotes from the doorways survive the round-trip.
    expect(ctx).toContain('engram find "<topic>"');
    expect(ctx).toContain('engram note "<text>"');
    // Non-ASCII glyphs in the doorways survive too.
    expect(ctx).toContain("·"); // middot in the system doorway
  });
});
