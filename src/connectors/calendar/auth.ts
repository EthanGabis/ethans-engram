// Calendar auth handler — invoked by `engram auth calendar`. Prompts for an
// iCal URL, smoke-tests the fetch by parsing at least one VEVENT, and
// persists creds to $ENGRAM_CALENDAR_CREDS (default
// ~/.engram/calendar.creds.json, mode 0600).
//
// Extracted from src/cli/commands/auth.ts as part of the connector-colocation
// refactor (Phase 1.6). `src/cli/commands/auth.ts` re-exports
// runAuthCalendar + CalendarCreds + CalendarAuthOpts so existing call sites
// (src/cli/index.ts, tests/cli/auth-calendar.test.ts) keep working unchanged.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { nowSeconds } from "../../clock";
import { makePrivate, writePrivateFile } from "../../private-files";

export interface CalendarCreds {
  ical_url: string;
  created_at: number;
  last_verified_at: number;
}

export interface CalendarAuthOpts {
  /** Override interactive prompts for testing. */
  promptFn?: (question: string, defaultVal?: string) => Promise<string>;
  /** Override fetch for testing. */
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
}

function calendarCredsPath(): string {
  return process.env.ENGRAM_CALENDAR_CREDS ?? join(homedir(), ".engram", "calendar.creds.json");
}

function redactUrl(_url: string): string {
  return "<redacted-ical-url>";
}

async function prompt(question: string, defaultVal?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim() || (defaultVal ?? "");
  } finally {
    rl.close();
  }
}

export async function runAuthCalendar(
  opts?: CalendarAuthOpts,
): Promise<{ ok: boolean; path?: string; error?: string; eventCount?: number }> {
  const path = calendarCredsPath();
  const askFn = opts?.promptFn ?? prompt;
  const doFetch = opts?.fetchFn ?? ((url, init) => fetch(url, init));

  if (existsSync(path)) {
    makePrivate(path);
    const answer = await askFn("Calendar auth already set. Replace? [y/N] ", "N");
    if (answer.toLowerCase() !== "y") {
      process.stdout.write("Keeping existing calendar auth.\n");
      return { ok: true, path };
    }
  }

  const url = await askFn("Paste private iCal URL: ");
  if (!url) {
    process.stderr.write("✗ iCal URL is required\n");
    return { ok: false, error: "iCal URL is required" };
  }

  // Smoke test: fetch + verify at least one VEVENT
  let eventCount: number;
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      process.stderr.write(`✗ fetch failed: HTTP ${res.status} for ${redactUrl(url)}\n`);
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const text = await res.text();
    const { parseICS } = await import("node-ical");
    const parsed = parseICS(text);
    eventCount = Object.values(parsed).filter(
      (e) => (e as { type?: string }).type === "VEVENT",
    ).length;
    if (eventCount === 0) {
      process.stderr.write(`✗ no VEVENT entries found in response from ${redactUrl(url)}\n`);
      return { ok: false, error: "no VEVENT entries found" };
    }
  } catch (err) {
    const e = err as Error;
    const isTimeout = e.name === "TimeoutError" || e.name === "AbortError";
    const msg = isTimeout ? "fetch timed out after 10s" : (e.message ?? String(err));
    // Strip the URL from error messages before writing to stderr
    const safeMsg = msg.replace(url, redactUrl(url));
    process.stderr.write(`✗ calendar smoke test failed: ${safeMsg}\n`);
    return { ok: false, error: msg };
  }

  const now = nowSeconds();
  const creds: CalendarCreds = { ical_url: url, created_at: now, last_verified_at: now };
  writePrivateFile(path, JSON.stringify(creds, null, 2));
  process.stdout.write(`✓ Calendar auth saved. Verified ${eventCount} events found.\n`);
  process.stdout.write(`  creds saved at ${path} (mode 600)\n`);
  return { ok: true, path, eventCount };
}
