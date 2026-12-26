#!/usr/bin/env bun
// Calendar adapter. Fetches a private iCal URL from creds (or — deprecated —
// from config.sources.calendar.ical_url), parses VEVENT entries via the
// shared ingestor, emits event_scheduled NDJSON on stdout.
//
// Pre-Phase-1.6 layout: this file lived at scripts/adapters/calendar.ts and
// did its own inline iCal parsing. Phase 1.6 moved the file into the
// colocated calendar connector and extracted the per-event normalize into
// `./normalize.ts`. The legacy path now contains a stub that delegates here.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../config";
import { calendarIngestor } from "./normalize";
import type { Event } from "../../types";

// Re-export so tests that import { parseIcal } from "../../scripts/adapters/calendar"
// keep working via the legacy stub's `export *` — Phase 2.2 removes the stub
// outright and tests will need to import from this file directly.
export { parseIcal } from "./normalize";

// ---------------------------------------------------------------------------
// Arg parsing — mirrors gmail.ts / git.ts
// ---------------------------------------------------------------------------

function parseUnixTsFromArgv(argv: string[], flag: string): number {
  const idx = argv.indexOf(flag);
  if (idx === -1) return -1;
  const val = argv[idx + 1];
  const n = Number(val);
  if (!val || !Number.isFinite(n) || n < 0) {
    process.stderr.write(`calendar adapter: invalid value for ${flag}: ${val}\n`);
    process.exit(1);
  }
  return n;
}

// ---------------------------------------------------------------------------
// iCal URL resolution: creds file first, deprecated config fallback second.
// ---------------------------------------------------------------------------

function resolveIcalUrl(): string | undefined {
  const credsPath = process.env.ENGRAM_CALENDAR_CREDS ?? join(homedir(), ".engram", "calendar.creds.json");

  if (existsSync(credsPath)) {
    try {
      const creds = JSON.parse(readFileSync(credsPath, "utf-8")) as { ical_url?: string };
      return creds.ical_url;
    } catch {
      process.stderr.write("calendar adapter: could not read calendar.creds.json\n");
      process.exit(1);
    }
  }

  // Fallback: legacy config key (deprecated — run `engram auth calendar` to migrate)
  const cfg = loadConfig();
  const icalUrl = cfg.sources?.calendar?.ical_url;
  if (icalUrl) {
    process.stderr.write(
      "calendar adapter: WARNING — reading ical_url from config is deprecated. Run `engram auth calendar` to migrate.\n",
    );
  }
  return icalUrl;
}

// ---------------------------------------------------------------------------
// Public entry point — also called in-process by the stub at the legacy
// scripts/adapters/calendar.ts path.
// ---------------------------------------------------------------------------

export interface RunCalendarAdapterOpts {
  argv?: string[];
}

export interface RunCalendarAdapterResult {
  events: Event[];
  /** True when no iCal URL is configured. Caller should exit 0 (this is a
   *  benign "calendar not set up" state, not a failure). */
  noConfig?: boolean;
}

export async function runCalendarAdapter(
  opts: RunCalendarAdapterOpts = {},
): Promise<RunCalendarAdapterResult> {
  const argv = opts.argv ?? process.argv.slice(2);

  const sinceArg = parseUnixTsFromArgv(argv, "--since-ts");
  const untilArg = parseUnixTsFromArgv(argv, "--until-ts");

  const sinceTs = sinceArg === -1 ? 0 : sinceArg;
  const untilTs = untilArg === -1 ? Math.floor(Date.now() / 1000) : untilArg;

  const icalUrl = resolveIcalUrl();
  if (!icalUrl) {
    process.stderr.write(
      "calendar adapter: no iCal URL configured. Run `engram auth calendar` to set it up.\n",
    );
    return { events: [], noConfig: true };
  }

  let text: string;
  try {
    // I8: 30s fetch timeout — prevents hung daemon tick on slow/unresponsive iCal server
    const res = await fetch(icalUrl, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      process.stderr.write(`calendar adapter: HTTP ${res.status} fetching iCal URL\n`);
      process.exit(1);
    }
    text = await res.text();
  } catch (err) {
    const e = err as Error;
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      process.stderr.write("calendar adapter: fetch timeout after 30s\n");
      process.exit(1);
    }
    const msg = e.message ?? String(err);
    const safeMsg = msg.replaceAll(icalUrl, "<redacted-ical-url>");
    process.stderr.write(`calendar adapter: network error: ${safeMsg}\n`);
    process.exit(1);
  }

  const events = calendarIngestor.normalize(text, { sinceTs, untilTs });
  return { events };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  runCalendarAdapter()
    .then(({ events, noConfig }) => {
      if (noConfig) return;
      for (const e of events) {
        console.log(JSON.stringify(e));
      }
      process.stderr.write(`calendar adapter: emitted ${events.length} events\n`);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`calendar adapter: fatal: ${msg}\n`);
      process.exit(1);
    });
}
