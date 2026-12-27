// Simulated clock + time formatting. Mirrors the mic-pulse pattern: core code
// never calls Date.now() — it calls nowSeconds() here. In replay/backfill
// mode the clock is driven by the harness; in live mode it defaults to wall.
//
// Display time: resolved from ENGRAM_TZ env var → config.user.timezone → UTC.
// The LLM sees absolute wall-clock times: each TIMELINE row is prefixed with
// HH:MM (via fmtLocalHM) plus a deterministic daypart. Full YYYY-MM-DD HH:MM
// stamps (via fmtLocal) are still reserved for human-facing metadata (lego
// headers, markdown front matter).

let simulated: number | null = null;

function resolveTZ(): string {
  if (process.env.ENGRAM_TZ) return process.env.ENGRAM_TZ;
  try {
    // require() avoids a circular ESM dependency (config does not import clock).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadConfig } = require("./config") as typeof import("./config");
    const tz = loadConfig().user.timezone;
    if (tz) return tz;
  } catch {
    // Config unavailable in test environments — fall through.
  }
  return "UTC";
}

let _tz: string | null = null;

export function getTZ(): string {
  if (_tz === null) _tz = resolveTZ();
  return _tz;
}

export function _resetTZForTest(): void {
  _tz = null;
}

export function setSimulatedTime(tsSeconds: number): void {
  simulated = Math.floor(tsSeconds);
}

export function clearSimulatedTime(): void {
  simulated = null;
}

export function nowSeconds(): number {
  return simulated ?? Math.floor(Date.now() / 1000);
}

export function isSimulated(): boolean {
  return simulated !== null;
}

/** The as-of read ceiling (unix seconds), or null in live mode. When the clock is
 *  SIMULATED — e.g. ENGRAM_NOW set for an as-of / benchmark read — agent-facing reads
 *  must not surface memory dated on/after "now"; this returns that cutoff. In LIVE mode
 *  it returns null (no ceiling), so memory with a future date (upcoming calendar events)
 *  still shows. Read paths apply it as `start_ts < cutoff` ONLY when non-null, so
 *  live reads are never clipped. */
export function asofCutoff(): number | null {
  return simulated;
}

/** Absolute timestamp in the configured TZ: "YYYY-MM-DD HH:MM[:SS]". Used for
 *  human-facing metadata (lego headers, markdown front matter). The LLM sees
 *  only the HH:MM tail of this via {@link fmtLocalHM}, not the full date. */
export function fmtLocal(ts: number, opts: { withSeconds?: boolean } = {}): string {
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: getTZ(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(opts.withSeconds ? { second: "2-digit" } : {}),
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = opts.withSeconds
    ? `${get("hour")}:${get("minute")}:${get("second")}`
    : `${get("hour")}:${get("minute")}`;
  return `${date} ${time}`;
}

/**
 * Local "HH:MM" wall-clock. Used by renderTimeline to prefix each row
 * with an absolute time instead of a delta offset from period start.
 * The LLM sees this directly in TIMELINE rows.
 */
export function fmtLocalHM(ts: number): string {
  return fmtLocal(ts).slice(-5);
}

/** Compact duration: "+0s", "+8s", "+3m52s", "+1h5m", "+2d3h".
 *  At most 2 units — drops the smallest when crossing into bigger ones. */
export function fmtDelta(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  let s = Math.abs(Math.round(seconds));
  if (s === 0) return "+0s";
  const days = Math.floor(s / 86400);
  s -= days * 86400;
  const hours = Math.floor(s / 3600);
  s -= hours * 3600;
  const mins = Math.floor(s / 60);
  s -= mins * 60;
  const secs = s;

  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins && !days) parts.push(`${mins}m`);
  if (secs && !days && !hours) parts.push(`${secs}s`);
  if (parts.length === 0) parts.push("0s");
  return sign + parts.slice(0, 2).join("");
}

/** "3m ago", "2d ago", "just now" — for prior-context rendering. */
export function fmtAgo(ts: number, refNow: number): string {
  const delta = refNow - ts;
  if (delta < 60) return "just now";
  return `${fmtDelta(delta).slice(1)} ago`;
}

/** DST-safe YYYY-MM-DD local date string for a unix-seconds timestamp.
 *  Thin alias over fmtLocal — kept as a named primitive so callers can
 *  express intent at the call site. */
export function dateStrOf(ts: number): string {
  return fmtLocal(ts).slice(0, 10);
}

// Each stored event needs several offsets, and a new formatter costs more than the format itself.
let offsetFormat: { tz: string; format: Intl.DateTimeFormat } | null = null;

/** Seconds to add to `ts` to get the local wall clock, read as if it were UTC. */
function localOffsetSec(ts: number): number {
  const tz = getTZ();
  if (offsetFormat?.tz !== tz) {
    offsetFormat = {
      tz,
      format: new Intl.DateTimeFormat("en-CA", {
        timeZone: tz, hourCycle: "h23",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      }),
    };
  }
  const parts = offsetFormat.format.formatToParts(new Date(ts * 1000));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) / 1000 - ts;
}

/** `days` calendar days after a YYYY-MM-DD date. */
function addDays(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Unix seconds of the first second of a local YYYY-MM-DD date. Around a clock change there are two
 *  candidates, one for the offset before the change and one for the offset after it. The answer is
 *  the first one that is on the date. Where midnight itself is skipped, that is 01:00. */
export function tsAtLocalMidnight(dateStr: string): number {
  const utcMidnight = Date.parse(`${dateStr}T00:00:00Z`) / 1000;
  const before = utcMidnight - localOffsetSec(utcMidnight - 86400);
  const after = utcMidnight - localOffsetSec(utcMidnight + 86400);
  const first = Math.min(before, after);
  return dateStrOf(first) === dateStr ? first : Math.max(before, after);
}

/** The window [start, end) of `days` local days. A day has 23 or 25 hours when the clock changes,
 *  so the end is the next local midnight and not start + 24 hours. */
export function localDayRange(dateStr: string, days = 1): { start: number; end: number } {
  return { start: tsAtLocalMidnight(dateStr), end: tsAtLocalMidnight(addDays(dateStr, days)) };
}

/**
 * DST-safe Sunday date string of the calendar week containing `ts` (local YYYY-MM-DD).
 *
 * Finds the weekday with Intl and then steps back in calendar days. Subtracting
 * `daysSinceSunday * 86400` seconds can land on the wrong day across a DST change.
 */
export function sundayDateOf(ts: number): string {
  const weekdayName = new Intl.DateTimeFormat("en-US", {
    timeZone: getTZ(), weekday: "short",
  }).format(new Date(ts * 1000));
  const DOW: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  const daysSinceSunday = DOW[weekdayName] ?? 0;
  if (daysSinceSunday === 0) return dateStrOf(ts);

  // Step in calendar days, not seconds. UTC date fields are safe for this, because only the
  // resulting date matters.
  const currentDate = dateStrOf(ts);
  const [y, mo, d] = currentDate.split("-").map(Number);
  const dUtc = new Date(Date.UTC(y!, mo! - 1, d! - daysSinceSunday));
  const yy = dUtc.getUTCFullYear();
  const mm = String(dUtc.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dUtc.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}
