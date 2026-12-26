// Pretty-printing helpers for the engram CLI. TTY-aware: ANSI colors + wrapping
// when stdout is a terminal; flat JSON when piped.

import type { Lego, Subject } from "../types";
import type { RawEventRow, SearchHit, SubjectCount } from "../db";
import { fmtLocal, fmtAgo, nowSeconds } from "../clock";
import type { CompactLegoView } from "./compact-view";
import type { EventDrilldownView } from "./event-view";

const isTTY = Boolean(process.stdout.isTTY);
const c = {
  reset: isTTY ? "\x1b[0m" : "",
  dim: isTTY ? "\x1b[2m" : "",
  bold: isTTY ? "\x1b[1m" : "",
  cyan: isTTY ? "\x1b[36m" : "",
  green: isTTY ? "\x1b[32m" : "",
  yellow: isTTY ? "\x1b[33m" : "",
  magenta: isTTY ? "\x1b[35m" : "",
  blue: isTTY ? "\x1b[34m" : "",
  red: isTTY ? "\x1b[31m" : "",
};

/**
 * Compose the full lego deep-dive view — header + content + children listing
 * + prev/next navigation hints — into a single string. This is what the
 * bare-no-args handler and every coord-lookup handler renders.
 *
 * Callers pass a structured record (lego + neighbors) returned from
 * `showLego()`. This lets the caller route the same data through the ERP
 * workspace shell (for MEMORY module) OR render a plain pretty view.
 */
function formatFallbackBanner(meta?: { fallback_note?: string }): string | null {
  if (!meta?.fallback_note) return null;
  return `${isTTY ? "\x1b[33m" : ""}⚠ ${meta.fallback_note}${isTTY ? "\x1b[0m" : ""}`;
}

export function prettyLegoView(
  data: {
    lego: Lego;
    children: Lego[];
    parent?: Lego;
    prev?: Lego;
    next?: Lego;
  },
  flags: Record<string, string | boolean> = {},
  meta?: { fallback_note?: string },
): string {
  const parts: string[] = [];
  const banner = formatFallbackBanner(meta);
  if (banner) parts.push(banner);
  parts.push(
    prettyLego(data.lego, {
      showTimeline: Boolean(flags["timeline"]),
      parentCoord: data.parent?.coord,
    }),
  );
  if (data.children.length > 0) {
    const byGrain = new Map<string, number>();
    for (const child of data.children) {
      byGrain.set(child.grain, (byGrain.get(child.grain) ?? 0) + 1);
    }
    const grainParts = Array.from(byGrain.entries())
      .map(([g, n]) => `${n} ${g}${n === 1 ? "" : "s"}`)
      .join(" · ");
    const header =
      byGrain.size === 1
        ? `── ${data.children.length} child ${grainParts} ──`
        : `── ${data.children.length} children (${grainParts}) ──`;
    parts.push(`\n${header}`);
    parts.push(prettyLegoList(data.children));
  }
  if (data.prev || data.next) {
    const hints: string[] = [];
    if (data.prev) hints.push(`prev: ${data.prev.coord}`);
    if (data.next) hints.push(`next: ${data.next.coord}`);
    parts.push(`\n${hints.join("  ·  ")}`);
  }
  return parts.join("\n");
}

export function truncateActor(id: string, max = 16): string {
  // emails → local-part
  const at = id.indexOf("@");
  if (at > 0) return id.slice(0, at);
  if (id.length <= max) return id;
  return id.slice(0, max - 1) + "…";
}

export function prettyCompactLegoView(
  view: CompactLegoView,
  _flags: Record<string, string | boolean> = {},
): string {
  const lines: string[] = [];
  if (view.stale) {
    lines.push(`${c.yellow}⚠ stale narrative — pending re-narration${c.reset}`);
  }
  if (view.note) {
    lines.push(c.yellow + view.note + c.reset);
    lines.push("");
  }
  lines.push(`${c.bold}${view.coord}${c.reset}  ${c.dim}${view.when}${c.reset}`);
  if (view.summary) lines.push(c.green + view.summary + c.reset);
  if (view.content) {
    lines.push("");
    lines.push(wrap(view.content, 80));
  }
  lines.push("");
  lines.push(`${c.dim}shape: ${view.shape.events} events · ${view.shape.children_count} children · ${view.shape.sources}${c.reset}`);
  if (view.actors.length > 0) {
    lines.push(`${c.dim}actors: ${view.actors.map((a) => truncateActor(a)).join(", ")}${c.reset}`);
  }
  if (view.cite.length > 0) {
    lines.push(`${c.dim}cite: [${view.cite.join(", ")}]${c.reset}`);
  }
  if (view.parent) {
    lines.push(`${c.dim}parent:${c.reset} ${c.bold}${view.parent.coord}${c.reset} — ${view.parent.summary}  ${c.dim}(${view.parent.view})${c.reset}`);
  }
  if (view.children.length > 0) {
    lines.push(`${c.dim}children:${c.reset}`);
    for (const child of view.children) {
      lines.push(`  - ${c.bold}${child.coord}${c.reset} — ${child.summary}  ${c.dim}(${child.view})${c.reset}`);
    }
  }
  if (view.ticks_hidden && view.ticks_hidden > 0) {
    lines.push(`${c.dim}  (${view.ticks_hidden} ticks hidden — use engram ${view.coord} --include-ticks to see all)${c.reset}`);
  }
  if (view.neighbors.prev || view.neighbors.next) {
    const hints: string[] = [];
    if (view.neighbors.prev) hints.push(`prev: ${view.neighbors.prev.coord}`);
    if (view.neighbors.next) hints.push(`next: ${view.neighbors.next.coord}`);
    lines.push(c.dim + hints.join("  ·  ") + c.reset);
  }
  if (view.prior_notes.length > 0) {
    lines.push(`${c.dim}prior_notes:${c.reset}`);
    for (const n of view.prior_notes) {
      lines.push(`  - ${c.cyan}${n.id}${c.reset} ${c.magenta}${n.type}${c.reset} — ${n.summary}  ${c.dim}${n.when} · ${n.refs_count} refs · ${n.view}${c.reset}`);
    }
  }
  lines.push("");
  lines.push(`${c.dim}more:${c.reset}`);
  lines.push(`  ${c.dim}full:       ${view.more.full}${c.reset}`);
  lines.push(`  ${c.dim}raw_events: ${view.more.raw_events}${c.reset}`);
  lines.push(`  ${c.dim}timeline:   ${view.more.timeline}${c.reset}`);
  return lines.join("\n");
}

export function prettyEventView(view: EventDrilldownView): string {
  const lines: string[] = [];
  const idStr = view.short_id ? `${c.bold}${view.short_id}${c.reset} ${c.dim}(${view.natural_id})${c.reset}` : c.bold + view.id + c.reset;
  lines.push(`${grainBadge("event")} ${idStr}  ${c.dim}${view.when}${c.reset}`);
  lines.push(`${c.dim}source:${c.reset} ${sourceColor(view.source)}${view.source}${c.reset}  ${c.dim}type:${c.reset} ${c.magenta}${view.type}${c.reset}`);
  if (view.container) {
    lines.push(`${c.dim}container:${c.reset} ${c.bold}${view.container.coord}${c.reset} — ${view.container.summary}  ${c.dim}(${view.container.view})${c.reset}`);
  }
  lines.push("");
  const payloadStr = typeof view.payload === "string" ? view.payload : JSON.stringify(view.payload, null, 2);
  lines.push(wrap(payloadStr, 80));
  if (view.refs && view.refs.length > 0) {
    lines.push("");
    lines.push(`${c.dim}refs:${c.reset}`);
    for (const r of view.refs) {
      lines.push(`  - ${c.bold}${r.id}${c.reset} ${c.dim}${r.source}${c.reset} — ${r.snippet}  ${c.dim}${r.when} · ${r.view}${c.reset}`);
    }
  }
  if (view.cited_by.length > 0) {
    lines.push("");
    lines.push(`${c.dim}cited_by:${c.reset}`);
    for (const n of view.cited_by) {
      lines.push(`  - ${c.cyan}${n.id}${c.reset} ${c.magenta}${n.type}${c.reset} — ${n.summary}  ${c.dim}${n.when} · ${n.view}${c.reset}`);
    }
  } else {
    lines.push("");
    lines.push(c.dim + "cited_by: (none)" + c.reset);
  }
  return lines.join("\n");
}

export function prettyLego(
  lego: Lego,
  opts: { showTimeline?: boolean; parentCoord?: string } = {},
): string {
  const header = grainBadge(lego.grain) + " " + c.bold + lego.coord + c.reset;
  const timespan = `${fmtLocal(lego.start_ts)} → ${fmtLocal(lego.end_ts)} IST`;
  const parentLine = opts.parentCoord ? ` ${c.dim}(in ${opts.parentCoord})${c.reset}` : "";
  const stats = formatStats(lego.stats);
  const subjects = formatSubjects(lego.subjects);

  const out: string[] = [];
  if (lego.state === "dirty") {
    out.push(`${c.yellow}⚠ stale narrative — pending re-narration${c.reset}`);
  }
  out.push(header + c.dim + "  " + timespan + c.reset + parentLine);
  if (stats) out.push(c.dim + stats + c.reset);
  if (lego.summary) out.push("\n" + c.green + lego.summary + c.reset);
  if (lego.content) out.push("\n" + wrap(lego.content, 90));
  if (subjects) out.push("\n" + c.dim + "subjects: " + c.reset + subjects);
  if (opts.showTimeline && lego.timeline) {
    out.push("\n" + c.dim + "── timeline ──" + c.reset);
    out.push(lego.timeline);
  }
  return out.join("\n");
}

export function prettySearchHits(hits: SearchHit[]): string {
  if (hits.length === 0) return c.dim + "(no matches)" + c.reset;
  const now = nowSeconds();
  return hits
    .map((h) => {
      const ago = fmtAgo(h.end_ts, now);
      const snippet = h.snippet.replace(/\[/g, c.yellow).replace(/\]/g, c.reset);
      const rankStr = h.rank ? `  ${c.dim}(rank ${h.rank.toFixed(2)})${c.reset}` : "";
      return `${grainBadge(h.grain)} ${c.bold}${h.coord}${c.reset} ${c.dim}${ago}${c.reset}${rankStr}\n  ${c.green}${h.summary}${c.reset}\n  ${c.dim}${snippet}${c.reset}`;
    })
    .join("\n\n");
}

export function prettySubjects(subjects: SubjectCount[]): string {
  if (subjects.length === 0) return c.dim + "(no subjects)" + c.reset;
  const maxCount = Math.max(...subjects.map((s) => s.event_count));
  const maxCountWidth = String(maxCount).length;
  return subjects
    .map((s) => {
      const count = String(s.event_count).padStart(maxCountWidth);
      return `${c.yellow}${count}${c.reset}  ${c.cyan}${s.kind}${c.reset}:${s.id}`;
    })
    .join("\n");
}

export function prettyLegoList(legos: Lego[], opts: { title?: string } = {}): string {
  if (legos.length === 0) return c.dim + "(none)" + c.reset;
  const now = nowSeconds();
  const lines: string[] = [];
  if (opts.title) lines.push(c.bold + opts.title + c.reset);
  for (const l of legos) {
    const ago = fmtAgo(l.end_ts, now);
    lines.push(
      `${grainBadge(l.grain)} ${c.bold}${l.coord}${c.reset} ${c.dim}${ago}${c.reset}  ${l.summary}`,
    );
  }
  return lines.join("\n");
}

export function prettyRawEvents(events: RawEventRow[]): string {
  if (events.length === 0) return c.dim + "(no events)" + c.reset;
  const lines: string[] = [];
  for (const e of events) {
    const time = c.dim + fmtLocal(e.ts, { withSeconds: true }) + " IST" + c.reset;
    const src = sourceColor(e.source) + e.source + c.reset;
    const type = c.magenta + e.type + c.reset;
    const detail = shortenPayload(e.payload);
    lines.push(`${time}  ${src} ${type}  ${detail}`);
  }
  return lines.join("\n");
}

// =====================
// Helpers
// =====================

function grainBadge(grain: string): string {
  const color =
    grain === "session"
      ? c.cyan
      : grain === "day"
        ? c.yellow
        : grain === "week"
          ? c.magenta
          : grain === "event"
            ? c.green
            : c.blue;
  return color + "[" + grain + "]" + c.reset;
}

function sourceColor(source: string): string {
  switch (source) {
    case "claude":
      return c.blue;
    case "git":
      return c.green;
    case "gmail":
      return c.yellow;
    case "calendar":
      return c.magenta;
    default:
      return "";
  }
}

function formatStats(stats: Record<string, unknown>): string {
  const keys = Object.keys(stats);
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}=${stats[k]}`).join(" · ");
}

function formatSubjects(subjects: Subject[]): string {
  if (!subjects || subjects.length === 0) return "";
  // show up to 6, collapse the rest
  const limited = subjects.slice(0, 6);
  const extra = subjects.length - limited.length;
  const rendered = limited.map((s) => `${s.kind}:${s.id}`).join(", ");
  return rendered + (extra > 0 ? `, +${extra} more` : "");
}

function shortenPayload(p: any): string {
  const str = (v: unknown, max: number) => {
    if (typeof v !== "string") return "";
    const clean = v.replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  if (p?.text) return `"${str(p.text, 120)}"`;
  if (p?.message) return `"${str(p.message, 120)}"`;
  if (p?.subject) {
    const snippet = p.snippet ? ` — ${str(p.snippet, 60)}` : "";
    return `"${str(p.subject, 80)}"${snippet}`;
  }
  if (p?.summary) return `"${str(p.summary, 120)}"`;
  return "";
}

function wrap(text: string, width: number): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    if ((current + " " + w).trim().length > width) {
      if (current) lines.push(current);
      current = w;
    } else {
      current = current ? current + " " + w : w;
    }
  }
  if (current) lines.push(current);
  return lines.join("\n");
}

export function prettyDirtyLegos(rows: import("../db").DirtyLegoRow[], now: number): string {
  if (rows.length === 0) return c.dim + "(no dirty legos — all narrations up to date)" + c.reset;
  const lines: string[] = [];
  lines.push(`${c.bold}grain     coord                   dirty since   content_len${c.reset}`);
  for (const r of rows) {
    const ago = fmtAgo(r.dirty_since, now);
    lines.push(
      `${c.cyan}${r.grain.padEnd(9)}${c.reset}${c.bold}${r.coord.padEnd(24)}${c.reset}${c.dim}${ago.padEnd(14)}${c.reset}${r.content_len}`,
    );
  }
  lines.push(`\n${c.dim}${rows.length} dirty lego${rows.length === 1 ? "" : "s"} — run: engram narrate${c.reset}`);
  return lines.join("\n");
}

/**
 * One-line summary for a raw event row — used by `engram raw --compact` to
 * give agents a human-readable preview without shipping the full payload.
 */
export { deriveRawSummary } from "./raw-summary";

/**
 * Day × source matrix as a plain-text grid. Days down rows, sources across
 * columns, counts in cells (0 when empty). Agents pipe JSON; TTY sees this.
 */
export function prettyCoverageMatrix(m: Record<string, Record<string, number>>): string {
  const days = Object.keys(m).sort();
  if (days.length === 0) return c.dim + "(no data)" + c.reset;
  const sources = [...new Set(days.flatMap((d) => Object.keys(m[d] ?? {})))].sort();
  const header = ["day".padEnd(14), ...sources.map((s) => s.padEnd(8))].join("│");
  const sep = "─".repeat(header.length);
  const lines = [header, sep];
  for (const d of days) {
    const row = m[d] ?? {};
    const cols = sources.map((s) => String(row[s] ?? 0).padEnd(8));
    lines.push([d.padEnd(14), ...cols].join("│"));
  }
  return lines.join("\n");
}

export function prettyCoverage(
  cov: Record<string, { min_ts: number; max_ts: number; count: number }>,
): string {
  const entries = Object.entries(cov);
  if (entries.length === 0) return c.dim + "(no events)" + c.reset;
  const now = nowSeconds();
  const maxCount = Math.max(...entries.map(([, v]) => v.count));
  const countWidth = String(maxCount).length;
  return entries
    .map(([source, v]) => {
      const count = String(v.count).padStart(countWidth);
      const first = fmtLocal(v.min_ts).slice(0, 10);
      const last = fmtLocal(v.max_ts).slice(0, 10);
      const lastAgo = fmtAgo(v.max_ts, now);
      return `${c.yellow}${count}${c.reset}  ${c.cyan}${source.padEnd(10)}${c.reset}  ${c.dim}${first} → ${last}${c.reset}  ${c.dim}(${lastAgo})${c.reset}`;
    })
    .join("\n");
}
