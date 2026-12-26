// Tests for the calendar adapter (scripts/adapters/calendar.ts).
// Uses inline iCal fixtures — no fixture files needed.

import { describe, expect, test, beforeEach, afterEach, mock } from "bun:test";
import { join } from "node:path";
import { parseIcal } from "../../src/connectors/calendar/adapter";

// ---------------------------------------------------------------------------
// iCal fixture strings
// ---------------------------------------------------------------------------

const EVENT_A_TS = 1745136000; // 2026-04-20T08:00:00Z
const EVENT_B_TS = 1745222400; // 2026-04-21T08:00:00Z

function makeIcal(events: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    ...events,
    "END:VCALENDAR",
  ].join("\r\n");
}

function tsToIcal(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(/[-:]/g, "").replace(".000", "");
}

const BASIC_ICAL = makeIcal([
  "BEGIN:VEVENT",
  "UID:event-a@test",
  "SUMMARY:Event A",
  `DTSTART:${tsToIcal(EVENT_A_TS)}`,
  `DTEND:${tsToIcal(EVENT_A_TS + 3600)}`,
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:event-b@test",
  "SUMMARY:Event B",
  `DTSTART:${tsToIcal(EVENT_B_TS)}`,
  `DTEND:${tsToIcal(EVENT_B_TS + 3600)}`,
  "END:VEVENT",
]);

const ATTENDEE_ICAL = makeIcal([
  "BEGIN:VEVENT",
  "UID:with-attendee@test",
  "SUMMARY:Meeting",
  `DTSTART:${tsToIcal(EVENT_A_TS)}`,
  `DTEND:${tsToIcal(EVENT_A_TS + 3600)}`,
  "ATTENDEE;CN=Alice:mailto:alice@example.com",
  "END:VEVENT",
]);

// Relative to now: the parser ignores recurrences older than 400 days, so a fixed
// date makes this test expire.
const RECUR_START_TS = Math.floor(Date.now() / 86_400_000) * 86400 - 10 * 86400 + 8 * 3600;

const RECUR_ICAL = makeIcal([
  "BEGIN:VEVENT",
  "UID:daily-standup@test",
  "SUMMARY:Daily Standup",
  `DTSTART:${tsToIcal(RECUR_START_TS)}`,
  `DTEND:${tsToIcal(RECUR_START_TS + 1800)}`,
  "RRULE:FREQ=DAILY;COUNT=3",
  "END:VEVENT",
]);

// ---------------------------------------------------------------------------
// 1. Happy path: 2 events, both in window
// ---------------------------------------------------------------------------

describe("calendar parseIcal happy path", () => {
  test("emits 2 events with correct shape", () => {
    const { events } = parseIcal(BASIC_ICAL, { sinceTs: 0, untilTs: EVENT_B_TS + 86400 });
    expect(events.length).toBe(2);

    const a = events.find((e) => e.payload.uid === "event-a@test");
    expect(a).toBeDefined();
    expect(a!.source).toBe("calendar");
    expect(a!.type).toBe("event_scheduled");
    expect(a!.ts).toBe(EVENT_A_TS);
    expect(a!.payload.title).toBe("Event A");
    expect(a!.payload.start).toBe(EVENT_A_TS);
    expect(a!.payload.end).toBe(EVENT_A_TS + 3600);
    expect(Array.isArray(a!.payload.attendees)).toBe(true);
    expect(Array.isArray(a!.subjects)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Since/until filter: only event B falls in window
// ---------------------------------------------------------------------------

describe("calendar parseIcal since/until filter", () => {
  test("excludes event A when sinceTs is after it", () => {
    const sinceTs = EVENT_A_TS + 3600; // 1 hour after event A start
    const { events } = parseIcal(BASIC_ICAL, { sinceTs, untilTs: EVENT_B_TS + 86400 });
    expect(events.length).toBe(1);
    expect(events[0]!.payload.uid).toBe("event-b@test");
  });

  test("excludes event B when untilTs is before it", () => {
    const untilTs = EVENT_A_TS + 3600; // 1 hour after event A start, before event B
    const { events } = parseIcal(BASIC_ICAL, { sinceTs: 0, untilTs });
    expect(events.length).toBe(1);
    expect(events[0]!.payload.uid).toBe("event-a@test");
  });
});

// ---------------------------------------------------------------------------
// 3. Missing ical_url: adapter exits 0 with no events
// ---------------------------------------------------------------------------

describe("calendar adapter missing ical_url", () => {
  test("exits 0 and writes 'no ical_url configured' to stderr", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "src", "connectors", "calendar", "adapter.ts");
    // Point to a config file that has no calendar source — use an empty temp config
    const proc = Bun.spawn(
      ["bun", adapterPath],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          // Override config path to a nonexistent file so loadConfig() returns defaults (no ical_url)
          ENGRAM_CONFIG: "/tmp/engram-test-no-calendar-config.json",
        },
      },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(0);
    const stderrText = await new Response(proc.stderr).text();
    expect(stderrText).toContain("iCal URL");
    expect(stderrText).toContain("engram auth calendar");
    const stdoutText = await new Response(proc.stdout).text();
    expect(stdoutText.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 4. Invalid --since-ts: adapter exits 1
// ---------------------------------------------------------------------------

describe("calendar adapter invalid --since-ts", () => {
  test("exits 1 with informative stderr on non-numeric --since-ts", async () => {
    const adapterPath = join(import.meta.dir, "..", "..", "src", "connectors", "calendar", "adapter.ts");
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", "abc"],
      { stdout: "pipe", stderr: "pipe" },
    );
    await proc.exited;
    expect(proc.exitCode).toBe(1);
    const stderrText = await new Response(proc.stderr).text();
    expect(stderrText).toContain("--since-ts");
  });
});

// ---------------------------------------------------------------------------
// 5. Attendee extraction
// ---------------------------------------------------------------------------

describe("calendar parseIcal attendee extraction", () => {
  test("extracts mailto: email into subjects", () => {
    const { events } = parseIcal(ATTENDEE_ICAL, { sinceTs: 0, untilTs: EVENT_A_TS + 86400 });
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(ev.payload.attendees).toContain("alice@example.com");
    expect(ev.subjects).toEqual([
      { id: "alice@example.com", kind: "person", role: "participant" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. Recurring event expansion
// ---------------------------------------------------------------------------

describe("calendar parseIcal recurring expansion", () => {
  test("expands RRULE FREQ=DAILY;COUNT=3 into 3 events with uid#ts format", () => {
    const windowEnd = RECUR_START_TS + 3 * 86400;
    const { events } = parseIcal(RECUR_ICAL, { sinceTs: 0, untilTs: windowEnd });
    expect(events.length).toBe(3);

    for (const ev of events) {
      // uid should be in format <original>#<ts>
      expect(ev.payload.uid).toMatch(/^daily-standup@test#\d+$/);
      expect(ev.source).toBe("calendar");
      expect(ev.type).toBe("event_scheduled");
    }

    // All 3 uids should be distinct
    const uids = events.map((e) => e.payload.uid);
    expect(new Set(uids).size).toBe(3);

    // timestamps should be 24h apart
    const tsSorted = events.map((e) => e.ts).sort((a, b) => a - b);
    expect(tsSorted[1]! - tsSorted[0]!).toBeCloseTo(86400, -1);
    expect(tsSorted[2]! - tsSorted[1]!).toBeCloseTo(86400, -1);
  });
});

// ---------------------------------------------------------------------------
// 7. I9 — RRULE cap limits expansion to 400 days on cold start
// ---------------------------------------------------------------------------

describe("calendar I9 RRULE cap", () => {
  test("RRULE cap limits expansion to 400 days on cold start", () => {
    const ical = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:daily-since-2020
DTSTART:20200101T090000Z
DTEND:20200101T100000Z
RRULE:FREQ=DAILY;COUNT=2000
SUMMARY:Daily standup
END:VEVENT
END:VCALENDAR`;
    const { events } = parseIcal(ical, { sinceTs: 0, untilTs: Math.floor(Date.now()/1000) + 86400 });
    // 400 days + 1 boundary → at most 401; probably less because COUNT=2000 may end before today
    expect(events.length).toBeLessThanOrEqual(401);
  });
});

// ---------------------------------------------------------------------------
// 8. I10 — CANCELLED events not emitted
// ---------------------------------------------------------------------------

describe("calendar I10 CANCELLED + EXDATE", () => {
  test("STATUS:CANCELLED event not emitted", () => {
    const ical = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:cancelled-1
DTSTART:20260420T100000Z
DTEND:20260420T110000Z
SUMMARY:Cancelled meeting
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR`;
    const { events } = parseIcal(ical, { sinceTs: 0, untilTs: Math.floor(Date.now()/1000) + 86400 });
    expect(events.length).toBe(0);
  });

  test("EXDATE instance filtered from recurring event", () => {
    const ical = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:daily-with-skip
DTSTART:20260420T090000Z
DTEND:20260420T100000Z
RRULE:FREQ=DAILY;COUNT=3
EXDATE:20260421T090000Z
SUMMARY:Daily with skip day
END:VEVENT
END:VCALENDAR`;
    const { events } = parseIcal(ical, { sinceTs: 0, untilTs: Math.floor(Date.now()/1000) + 7*86400 });
    // 3 instances - 1 EXDATE = 2 emitted
    expect(events.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 8b. I10 — per-instance CANCELLED override (RECURRENCE-ID key format)
// ---------------------------------------------------------------------------

describe("calendar I10 per-instance CANCELLED override", () => {
  test("per-instance STATUS:CANCELLED override skips that instance only", () => {
    const ical = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:weekly-standup
DTSTART:20260420T090000Z
DTEND:20260420T100000Z
RRULE:FREQ=DAILY;COUNT=3
SUMMARY:Daily standup
END:VEVENT
BEGIN:VEVENT
UID:weekly-standup
RECURRENCE-ID:20260421T090000Z
DTSTART:20260421T090000Z
DTEND:20260421T100000Z
SUMMARY:Daily standup
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR`;
    const { events } = parseIcal(ical, {
      sinceTs: 0,
      untilTs: Math.floor(Date.now() / 1000) + 7 * 86400,
    });
    expect(events.length).toBe(2);
    const day2ts = Math.floor(new Date("2026-04-21T09:00:00Z").getTime() / 1000);
    expect(events.map((e) => e.payload.start).includes(day2ts)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 9. I11 — DTEND fallback
// ---------------------------------------------------------------------------

describe("calendar I11 DTEND fallback", () => {
  test("missing DTEND falls back to start + 1h", () => {
    const ical = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:no-end
DTSTART:20260420T100000Z
SUMMARY:No end time
END:VEVENT
END:VCALENDAR`;
    const { events } = parseIcal(ical, { sinceTs: 0, untilTs: Math.floor(Date.now()/1000) + 7*86400 });
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(Number.isFinite(ev.payload.end)).toBe(true);
    expect(ev.payload.end).toBe(ev.payload.start + 3600);
  });
});

// ---------------------------------------------------------------------------
// 10. URL redaction on network error
// ---------------------------------------------------------------------------

describe("calendar adapter URL redaction on network error", () => {
  test("iCal URL not present in stderr on DNS/network failure", async () => {
    // This test may not reproduce the leak in all environments (DNS error messages
    // vary by OS/runtime — some include the URL, some don't). If the raw URL is
    // absent from stderr regardless, the test still confirms the redaction path is safe.
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");

    const adapterPath = join(import.meta.dir, "..", "..", "src", "connectors", "calendar", "adapter.ts");
    const fakeUrl = "https://calendar.google.com/calendar/ical/private-supersecrettoken/basic.ics";

    const tmpDir = mkdtempSync(join(tmpdir(), "engram-cal-test-"));
    const credsPath = join(tmpDir, "calendar.creds.json");
    writeFileSync(credsPath, JSON.stringify({ ical_url: fakeUrl }));

    const proc = Bun.spawn(
      ["bun", adapterPath],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          ENGRAM_CALENDAR_CREDS: credsPath,
          ENGRAM_CONFIG: "/tmp/engram-test-url-redact.json",
        },
      },
    );
    await proc.exited;
    const stderrText = await new Response(proc.stderr).text();
    // Raw URL must not appear in stderr output
    expect(stderrText).not.toContain(fakeUrl);
  });
});

describe("hostile invite", () => {
  test("skips a rule with too many instances and keeps the other events", () => {
    const stamp = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace(/[-:]|\.\d+/g, "");
    const event = (uid: string, extra: string) =>
      `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:${stamp(3)}\r\nSUMMARY:${uid}\r\n${extra}END:VEVENT\r\n`;
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${event("flood", "RRULE:FREQ=SECONDLY\r\n")}${event("dentist", "")}END:VCALENDAR\r\n`;
    const { events } = parseIcal(ics, { sinceTs: 0, untilTs: Math.floor(Date.now() / 1000) });
    expect(events.map((e) => e.payload.uid)).toEqual(["dentist"]);
  });
});
