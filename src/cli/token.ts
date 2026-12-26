// Shared coord resolution utilities — used by both index.ts and workspace-derivers.ts.

import { fmtLocal, nowSeconds, sundayDateOf } from "../clock";
import { dayCoord, dayCoordToTsRange } from "../grouper/day";
import { weekCoord, weekCoordToTsRange } from "../grouper/week";
import { parseTreeCoord, dayLegoCoord } from "../render/tree-coord";

export function grainFromCoord(coord: string): "session" | "day" | "week" | null {
  if (coord.startsWith("W-")) return "week";
  if (coord.startsWith("D-")) return "day";
  if (coord.startsWith("S-")) return "session";
  return null;
}

function dateNDaysAgo(n: number): string {
  return fmtLocal(nowSeconds() - n * 86400).slice(0, 10);
}

function sundayNWeeksAgo(n: number): string {
  const refTs = nowSeconds() - n * 7 * 86400;
  return sundayDateOf(refTs);
}

function isValidYmd(y: number, m: number, d: number): boolean {
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

export function resolveToken(token: string): { coord: string; grain: "session" | "day" | "week" } | null {
  // Strict D-/W- coord validation
  const dwM = token.match(/^([DW])-(\d{4})-(\d{2})-(\d{2})$/);
  if (dwM) {
    const [, prefix, ys, ms, ds] = dwM;
    const y = parseInt(ys!, 10);
    const m = parseInt(ms!, 10);
    const d = parseInt(ds!, 10);
    if (!isValidYmd(y, m, d)) return null;
    return { coord: token, grain: prefix === "W" ? "week" : "day" };
  }
  // Orchestrator datetime format (S-YYYY-MM-DDTHH:MM, optional ~N
  // disambiguator). Tried before the legacy numeric branch so a new-format
  // coord doesn't accidentally fall through to the numeric path.
  const stNewM = token.match(/^(S)-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?:-[0-9a-f]+)?(?:~\d+)?$/);
  if (stNewM) {
    return { coord: token, grain: "session" };
  }
  // Legacy numeric S- coord (S-<unix_ts>) — kept for pre-cutover DBs.
  const stM = token.match(/^(S)-(\d+)$/);
  if (stM) {
    const [, , ns] = stM;
    const n = parseInt(ns!, 10);
    if (!Number.isInteger(n) || n <= 0) return null;
    return { coord: token, grain: "session" };
  }
  if (token === "today") return { coord: `D-${dateNDaysAgo(0)}`, grain: "day" };
  if (token === "day") return { coord: `D-${dateNDaysAgo(0)}`, grain: "day" };
  if (token === "yesterday") return { coord: `D-${dateNDaysAgo(1)}`, grain: "day" };
  if (token === "week" || token === "this-week") return { coord: `W-${sundayNWeeksAgo(0)}`, grain: "week" };
  if (token === "last-week") return { coord: `W-${sundayNWeeksAgo(1)}`, grain: "week" };
  const dM = token.match(/^(\d+)d$/);
  if (dM) return { coord: `D-${dateNDaysAgo(parseInt(dM[1]!, 10))}`, grain: "day" };
  const wM = token.match(/^(\d+)w$/);
  if (wM) return { coord: `W-${sundayNWeeksAgo(parseInt(wM[1]!, 10))}`, grain: "week" };
  // Bare YYYY-MM-DD shortcut with strict validation
  const ymdM = token.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymdM) {
    const [, ys, ms, ds] = ymdM;
    const y = parseInt(ys!, 10);
    const m = parseInt(ms!, 10);
    const d = parseInt(ds!, 10);
    if (!isValidYmd(y, m, d)) return null;
    return { coord: `D-${token}`, grain: "day" };
  }
  return null;
}

/** A find time-WINDOW token → [start, end) unix-seconds. Accepts a single day (`1.2.2025`), a week
 *  (`W.1.2.2025`), or a range `a..b` (`1.2.2025..28.2.2025`). Returns null for anything that isn't a
 *  date/week/range, so a non-window trailing token stays part of the find query. DST-safe: the day/week
 *  ts-ranges come from the same local-midnight math the tree view uses. */
export function parseWindow(token: string): { start: number; end: number } | null {
  if (token.includes("..")) {
    const parts = token.split("..");
    if (parts.length !== 2) return null;
    const a = dateTokenRange(parts[0]!);
    const b = dateTokenRange(parts[1]!);
    if (!a || !b) return null;
    return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
  }
  return dateTokenRange(token);
}

function dateTokenRange(token: string): { start: number; end: number } | null {
  const t = token.trim();
  // MONTH form `M.YYYY` (e.g. `3.2025` → all of March 2025) — 2 parts, so parseTreeCoord (which needs D.M.YYYY)
  // won't catch it. Range = [first-of-month, first-of-NEXT-month), DST-safe via the local-midnight day ranges.
  const mm = t.match(/^(\d{1,2})\.(\d{4})$/);
  if (mm) {
    const m = Number(mm[1]), y = Number(mm[2]);
    if (m < 1 || m > 12) return null;
    const pad = (n: number) => String(n).padStart(2, "0");
    const start = dayCoordToTsRange(`D-${y}-${pad(m)}-01`);
    const end = dayCoordToTsRange(`D-${m === 12 ? y + 1 : y}-${pad(m === 12 ? 1 : m + 1)}-01`);
    if (!start || !end) return null;
    return { start: start.start, end: end.start };
  }
  const tc = parseTreeCoord(t);
  if (!tc || tc.kind === "item") return null; // a window is a whole day or week, not a sub-position
  if (tc.kind === "week") {
    const ts = Math.floor(Date.UTC(tc.y, tc.m - 1, tc.d, 12, 0, 0) / 1000);
    return weekCoordToTsRange(weekCoord(ts));
  }
  return dayCoordToTsRange(dayLegoCoord(tc));
}

export function resolveGrainAlias(token: string): "session" | "day" | "week" | null {
  if (token === "session" || token === "sessions") return "session";
  return null;
}

// Re-export dayCoord and weekCoord for callers that need them alongside resolveToken
export { dayCoord, weekCoord };
