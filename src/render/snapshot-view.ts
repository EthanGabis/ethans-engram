// The session-start snapshot, rendered in the unified shape: "you are here:
// this week", the week's days (date-coords + one-line summaries), a last-week
// pointer, and the routing footer. Text output — the agent reads it.
//
// engram is memory of the PAST; the agent IS the present, so there is no "now"
// box and no synthesized week line (the in-progress week is unnarrated). The
// recent days ARE the orientation.

import type { Database } from "bun:sqlite";
import { lookup, legoCoordToDate } from "./tree-coord";
import { redact } from "./redact";
import { getTZ } from "../clock";

const trim = (s: string | null, n = 92) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
export function dateCoordOfTs(ts: number): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: getTZ(), year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts * 1000));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${Number(g("day"))}.${Number(g("month"))}.${g("year")}`;
}

/** Render the snapshot for the given "now" (unix seconds). */
export function renderSnapshot(db: Database, nowTs: number): string {
  const today = dateCoordOfTs(nowTs);
  const lastWeek = `W.${dateCoordOfTs(nowTs - 7 * 86400)}`;
  const out: string[] = [];
  out.push(`ENGRAM · the user's memory`);
  out.push(`you are here:  memory  ›  [this week]`, "");

  const wk = lookup(db, `W.${today}`);
  if (wk && wk.children.length) {
    for (const d of wk.children) {
      const dc = legoCoordToDate(d.coord) ?? d.coord;
      const sum = (d.summary ?? "").trim();
      out.push(`  ${dc.padEnd(12)} ${sum ? trim(sum) : "— today (in progress)"}`);
    }
  } else {
    out.push(`  (no narrated days yet this week)`);
  }

  out.push("", `  ← last week:  engram ${lastWeek}`);
  out.push(
    `  read a day: engram <date>   ·   search: engram search "…"   ·   note: engram note <coord> "…"   ·   protocol: engram skill`,
  );
  return redact(out.join("\n"));
}
