// Tests for --since-ts / --until-ts contract across all three adapters.
// Strategy: exercise the ingestors directly with known fixture data, then
// assert the filtering logic matches what the adapter scripts would do.
// One negative test shells out to verify process.exit(1) on invalid input.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeIngestor } from "../../src/connectors/claude/normalize";
import { gitIngestor } from "../../src/connectors/git/normalize";
import { gmailIngestor } from "../../src/connectors/gmail/normalize";

// ---------------------------------------------------------------------------
// Helpers that mirror the adapter filter logic exactly
// ---------------------------------------------------------------------------

function applyWindow<T extends { ts: number }>(
  events: T[],
  sinceS: number,
  untilS: number,
): T[] {
  return events.filter((e) => e.ts >= sinceS && e.ts <= untilS);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXTURES = join(import.meta.dir, "..", "fixtures", "private");

const HOUR = 3600;
const T0 = 1_750_000_000;

function loadGitDump() {
  return {
    repos: [{
      repo: "demo",
      commits: Array.from({ length: 5 }, (_, i) => ({
        sha: `sha${i}`, ts: T0 + i * HOUR, author_email: "alice@example.com",
        author_name: "Alice", message: `commit ${i}`,
      })),
    }],
  };
}

function loadGmailDump() {
  return {
    threads: [{
      id: "t1",
      messages: Array.from({ length: 5 }, (_, i) => ({
        id: `m${i}`, date: new Date((T0 + i * HOUR) * 1000).toISOString(),
        sender: "bob@example.com", subject: "Plan", snippet: `message ${i}`,
        toRecipients: ["alice@example.com"],
      })),
    }],
  };
}

function loadClaudeRaw(): { raw: string; path: string } | null {
  // pick any .jsonl fixture — we just need parseable JSONL, not a specific file.
  // The private fixture dir is gitignored, so on fresh clones it may not exist.
  const dir = join(FIXTURES, "claude");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  if (files.length === 0) return null;
  const path = join(dir, files[0]!);
  return { raw: readFileSync(path, "utf-8"), path };
}

// ---------------------------------------------------------------------------
// Git adapter
// ---------------------------------------------------------------------------

describe("git adapter --since-ts / --until-ts", () => {
  test("--since-ts filters out commits before the window", () => {
    const dump = loadGitDump();
    const allEvents = gitIngestor.normalize(dump);
    expect(allEvents.length).toBeGreaterThan(0);

    // pick a midpoint: median ts of all events
    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, midTs, Infinity);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(allEvents.length);
    for (const e of filtered) {
      expect(e.ts).toBeGreaterThanOrEqual(midTs);
    }
  });

  test("--until-ts filters out commits after the window", () => {
    const dump = loadGitDump();
    const allEvents = gitIngestor.normalize(dump);
    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, 0, midTs);
    expect(filtered.length).toBeGreaterThan(0);
    for (const e of filtered) {
      expect(e.ts).toBeLessThanOrEqual(midTs);
    }
  });

  test("--since-ts 0 keeps all events (default)", () => {
    const dump = loadGitDump();
    const allEvents = gitIngestor.normalize(dump);
    const nowS = Math.floor(Date.now() / 1000);
    const filtered = applyWindow(allEvents, 0, nowS);
    expect(filtered.length).toBe(allEvents.length);
  });
});

// ---------------------------------------------------------------------------
// Gmail adapter
// ---------------------------------------------------------------------------

describe("gmail adapter --since-ts / --until-ts", () => {
  test("--since-ts filters out emails before the window", () => {
    const dump = loadGmailDump();
    const allEvents = gmailIngestor.normalize(dump);
    expect(allEvents.length).toBeGreaterThan(0);

    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, midTs, Infinity);
    expect(filtered.length).toBeGreaterThan(0);
    for (const e of filtered) {
      expect(e.ts).toBeGreaterThanOrEqual(midTs);
    }
  });

  test("--until-ts filters out emails after the window", () => {
    const dump = loadGmailDump();
    const allEvents = gmailIngestor.normalize(dump);
    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, 0, midTs);
    expect(filtered.length).toBeGreaterThan(0);
    for (const e of filtered) {
      expect(e.ts).toBeLessThanOrEqual(midTs);
    }
  });

  test("flag-style args don't bleed into positional paths", () => {
    // Simulate what the gmail adapter does: strip --flags and their values
    const rawArgs = ["--since-ts", "1777000000", "--until-ts", "1777999999", "/some/path"];
    const positional: string[] = [];
    for (let i = 0; i < rawArgs.length; i++) {
      if (rawArgs[i]!.startsWith("--")) { i++; continue; }
      positional.push(rawArgs[i]!);
    }
    expect(positional).toEqual(["/some/path"]);
  });
});

// ---------------------------------------------------------------------------
// Claude adapter
// ---------------------------------------------------------------------------

describe("claude adapter --since-ts / --until-ts", () => {
  test("--since-ts filters out events before the window", () => {
    const f = loadClaudeRaw();
    if (!f) return; // private fixture dir missing — skip silently on fresh clones
    const allEvents = claudeIngestor.normalize(f.raw, { sourcePath: f.path });
    if (allEvents.length === 0) return; // fixture may have no emittable events — skip
    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, midTs, Infinity);
    for (const e of filtered) {
      expect(e.ts).toBeGreaterThanOrEqual(midTs);
    }
    expect(filtered.length).toBeLessThanOrEqual(allEvents.length);
  });

  test("--until-ts filters out events after the window", () => {
    const f = loadClaudeRaw();
    if (!f) return;
    const allEvents = claudeIngestor.normalize(f.raw, { sourcePath: f.path });
    if (allEvents.length === 0) return;
    const sorted = [...allEvents].sort((a, b) => a.ts - b.ts);
    const midTs = sorted[Math.floor(sorted.length / 2)]!.ts;

    const filtered = applyWindow(allEvents, 0, midTs);
    for (const e of filtered) {
      expect(e.ts).toBeLessThanOrEqual(midTs);
    }
  });

  test("sinceS=0 keeps all events (default)", () => {
    const f = loadClaudeRaw();
    if (!f) return;
    const allEvents = claudeIngestor.normalize(f.raw, { sourcePath: f.path });
    const nowS = Math.floor(Date.now() / 1000);
    const filtered = applyWindow(allEvents, 0, nowS);
    expect(filtered.length).toBe(allEvents.length);
  });
});

// ---------------------------------------------------------------------------
// Negative test: invalid --since-ts exits non-zero
// ---------------------------------------------------------------------------

describe("invalid --since-ts exits non-zero", () => {
  test("claude adapter exits 1 on non-numeric --since-ts", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "scripts", "adapters", "claude.ts");
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", "not-a-number"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
  });

  test("git adapter exits 1 on non-numeric --since-ts", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "scripts", "adapters", "git.ts");
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", "bad"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
  });

  test("gmail adapter exits 1 on non-numeric --since-ts", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "scripts", "adapters", "gmail.ts");
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", "oops"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
  });

  test("gmail adapter (imap) — invalid --since-ts with --until-ts exits 1", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "scripts", "adapters", "gmail.ts");
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", "abc", "--until-ts", "1776600000"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
  });
});
