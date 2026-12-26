// Calendar ingestor.
// Parses an iCal text payload (RFC 5545) into Engram events. One event per
// VEVENT instance, with RRULE expansion (capped at CAP_DAYS lookback for
// memory safety), EXDATE filtering, per-instance CANCELLED-override skip,
// and an RFC 5545 end-time fallback chain.
//
// Subjects:
//   - each ATTENDEE → person · participant
//
// Dumb-system: no parsing heuristics, no importance classification — just a
// faithful translation of source fields. Extracted from
// scripts/adapters/calendar.ts as part of the connector-colocation refactor
// (Phase 1.6).

import { parseICS } from "node-ical";
import type { Event, IngestContext, Ingestor, Subject } from "../../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AttendeeRaw {
  params?: { CN?: string };
  val?: string;
}

interface CalendarEventPayload {
  uid: string;
  title: string;
  start: number;
  end: number;
  location?: string;
  attendees: string[];
}

// Calendar events are a structural subtype of Engram Event (source pinned to
// "calendar", type pinned to "event_scheduled"). Kept as a named alias for
// readability — emitted as plain Event from the ingestor.
export interface CalendarEvent {
  ts: number;
  source: "calendar";
  type: "event_scheduled";
  payload: CalendarEventPayload;
  subjects: Subject[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractAttendeeId(raw: AttendeeRaw): string {
  const val = raw.val ?? "";
  if (val.startsWith("mailto:")) return val.slice("mailto:".length);
  if (raw.params?.CN) return raw.params.CN;
  return val;
}

function normalizeAttendees(attendee: AttendeeRaw | AttendeeRaw[] | undefined): string[] {
  if (!attendee) return [];
  const list = Array.isArray(attendee) ? attendee : [attendee];
  return list.map(extractAttendeeId);
}

function toSec(d: Date | string): number {
  return Math.floor(new Date(d).getTime() / 1000);
}

// RFC5545 duration string (e.g. "PT1H30M") → milliseconds. Returns NaN if unparseable.
function parseIcalDuration(s: string): number {
  const m = s.match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return NaN;
  const [, w, d, h, mi, s2] = m as [string, string?, string?, string?, string?, string?];
  const ms = ((+(w??0))*7*86400 + (+(d??0))*86400 + (+(h??0))*3600 + (+(mi??0))*60 + (+(s2??0))) * 1000;
  return ms > 0 ? ms : NaN;
}

// I11: RFC 5545 fallback chain — ev.end → ev.duration → startTs + 1h.
// node-ical sets ev.end = ev.start when DTEND is absent, so require end > start.
function eventEndTs(ev: any, startTs: number): number {
  if (ev.end) {
    const e = toSec(ev.end);
    if (Number.isFinite(e) && e > startTs) return e;
  }
  if (ev.duration) {
    const ms = typeof ev.duration === "number"
      ? ev.duration
      : parseIcalDuration(String(ev.duration));
    if (Number.isFinite(ms) && ms > 0) return startTs + Math.floor(ms / 1000);
  }
  return startTs + 3600;
}

// I9: Cap for RRULE expansion — memory-safety for long-running recurring events on cold start.
// Without this, a daily event since 2020 with sinceTs=0 expands ~2000+ instances into RAM.
const CAP_DAYS = 400;

// ---------------------------------------------------------------------------
// Pure iCal text → events. Re-exported here AND through the ingestor below so
// existing tests (tests/adapters/calendar.test.ts) keep importing parseIcal
// unchanged after the move.
// ---------------------------------------------------------------------------
export function parseIcal(
  text: string,
  opts: { sinceTs: number; untilTs: number },
): { events: CalendarEvent[] } {
  const { sinceTs, untilTs } = opts;
  const parsed = parseICS(text);
  const out: CalendarEvent[] = [];

  for (const entry of Object.values(parsed)) {
    if ((entry as { type?: string }).type !== "VEVENT") continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ev = entry as any;

    // I10: Skip entire event if STATUS:CANCELLED
    if (ev.status === "CANCELLED") continue;

    const uid: string = ev.uid ?? "";
    const title: string = ev.summary ?? "";
    const location: string | undefined = ev.location || undefined;
    const attendees = normalizeAttendees(ev.attendee as AttendeeRaw | AttendeeRaw[]);
    const subjects: Subject[] = attendees.map((id) => ({ id, kind: "person", role: "participant" }));

    if (ev.rrule) {
      // I9: Cap lower bound to 400 days ago — prevents OOM on cold start (sinceTs=0)
      // with long-running recurring events expanding back to 1970.
      const floorTs = Math.max(sinceTs, Math.floor(Date.now() / 1000) - CAP_DAYS * 86400);
      const winStart = new Date(floorTs * 1000);
      const winEnd = new Date(untilTs * 1000);

      // I10: Build EXDATE set — node-ical does NOT honor EXDATE in rrule.between()
      const exdateMs = new Set<number>();
      if (ev.exdate) {
        for (const key of Object.keys(ev.exdate)) {
          const d = new Date((ev.exdate as any)[key]);
          if (!isNaN(d.getTime())) exdateMs.add(d.getTime());
        }
      }

      // I11: Compute duration once from parent event for use in each instance
      const parentStartTs = toSec(ev.start);
      const parentEndTs = eventEndTs(ev, parentStartTs);
      const durationSec = parentEndTs - parentStartTs;

      // Anyone can send an invite. The library throws on a rule with too many instances
      // (FREQ=SECONDLY): skip that event, or it stops the import of the whole calendar.
      let instances: Date[];
      try {
        instances = ev.rrule.between(winStart, winEnd, true);
      } catch (err) {
        process.stderr.write(`calendar: skipped a recurring event: ${err instanceof Error ? err.message : String(err)}\n`);
        continue;
      }
      for (const instance of instances) {
        // I10: Skip EXDATE instances
        if (exdateMs.has(instance.getTime())) continue;

        // I10: Check per-instance CANCELLED override from ev.recurrences
        // node-ical stores recurrence overrides at both the full ISO key (with ms) and date-only key
        if (ev.recurrences) {
          const fullKey = instance.toISOString();
          const dateKey = fullKey.slice(0, 10);
          const override = (ev.recurrences as any)[fullKey] ?? (ev.recurrences as any)[dateKey];
          if (override && override.status === "CANCELLED") continue;
        }

        const ts = Math.floor(instance.getTime() / 1000);
        const endTs = ts + durationSec;
        out.push({
          ts,
          source: "calendar",
          type: "event_scheduled",
          payload: { uid: `${uid}#${ts}`, title, start: ts, end: endTs, location, attendees },
          subjects,
        });
      }
    } else {
      const ts = toSec(ev.start);
      if (ts < sinceTs || ts > untilTs) continue;
      // I11: Use fallback chain for end timestamp
      const endTs = eventEndTs(ev, ts);
      out.push({
        ts,
        source: "calendar",
        type: "event_scheduled",
        payload: { uid, title, start: ts, end: endTs, location, attendees },
        subjects,
      });
    }
  }

  return { events: out };
}

// ---------------------------------------------------------------------------
// Ingestor wrapper.
//
// Note: calendar's `normalize` shape differs from gmail's. Gmail takes a
// structured JSON dump and a userEmails ctx; calendar takes a raw iCal TEXT
// string and a since/until window (so RRULE expansion knows where to start /
// stop). We extend IngestContext with the optional bounds rather than
// inventing a new interface, since adapter.ts is the only in-process caller
// that hands an Engram-Event-shaped output back through the dispatcher.
// ---------------------------------------------------------------------------

export interface CalendarNormalizeCtx extends IngestContext {
  sinceTs?: number;
  untilTs?: number;
}

export const calendarIngestor: Omit<Ingestor, "normalize"> & {
  normalize(raw: unknown, ctx?: CalendarNormalizeCtx): Event[];
} = {
  id: "calendar",

  normalize(raw: unknown, ctx?: CalendarNormalizeCtx): Event[] {
    if (typeof raw !== "string") return [];
    const sinceTs = ctx?.sinceTs ?? 0;
    const untilTs = ctx?.untilTs ?? Math.floor(Date.now() / 1000);
    // CalendarEventPayload has named fields but no index signature, so TS
    // rejects a direct cast to Event[] (which needs Record<string, unknown>).
    // Double-cast via unknown is the minimal fix — doesn't widen the public type.
    return parseIcal(raw, { sinceTs, untilTs }).events as unknown as Event[];
  },
};
