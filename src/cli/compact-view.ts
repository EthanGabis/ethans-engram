// Compact lego envelope — ~30x smaller than the full lego+children dump.
// Applies Format F principles to the agent UI: the response carries what
// the agent needs to reason (summary + content + shape + actors + a few
// citations) and every graph reference ships with its exact drill-down
// command so the agent never has to guess.
//
// Full lego objects are available via `engram <coord> --full`. The compact
// view is the default.

import type { Database } from "bun:sqlite";
import type { Lego } from "../types";
import { weekCoordToTsRange } from "../grouper/week";
import {
  getChildLegos,
  getParentLego,
  getPrevLego,
  getNextLego,
  getEventIdsForLego,
  countDisplayableEventsForLego,
  getRawEventsForDisplay,
  getPriorNotesForLego,
  shortIdOf,
  type RawEventRow,
  type PriorNote,
} from "../db";
import { fmtAgo, fmtLocal, nowSeconds } from "../clock";
import { deriveRawSummary } from "./raw-summary";

export interface CompactLegoRef {
  coord: string;
  summary: string;
  view: string;
}

export interface CompactPriorNote {
  id: string;
  type: string;
  summary: string;
  when: string;
  refs_count: number;
  view: string;
}

// One row in the flat chronological timeline returned with --timeline on a
// day or week lego. Gives the agent the concrete facts (sessions, commits,
// emails, calendar) behind the compressed narrative, in one round-trip.
export interface TimelineEntry {
  ts: number;
  when: string;
  source: string;       // "session" | "day" | "git" | "gmail" | "calendar"
  summary: string;
  coord?: string;        // drill target when applicable
}

export interface CompactLegoView {
  coord: string;
  when: string;
  when_relative: string;
  when_absolute: string;
  summary: string;
  content: string;
  shape: {
    events: number;
    children_count: number;
    sources: string;
  };
  actors: string[];
  cite: string[];
  parent: CompactLegoRef | null;
  children: CompactLegoRef[];
  neighbors: {
    prev: CompactLegoRef | null;
    next: CompactLegoRef | null;
  };
  prior_notes: CompactPriorNote[];
  more: {
    full: string;
    raw_events: string;
    timeline: string;
  };
  note?: string;
  stale?: boolean;
  ticks_hidden?: number;  // set when day view suppresses ticks from children[]
  timeline?: TimelineEntry[];  // populated on day/week when --timeline passed
}

function whenAbsolute(lego: Lego): string {
  if (lego.grain === "week") {
    const start = fmtLocal(lego.start_ts).slice(5, 10);
    const range = weekCoordToTsRange(lego.coord);
    const end = fmtLocal((range?.end ?? lego.end_ts) - 1).slice(5, 10);
    return `${start}–${end}`;
  }
  if (lego.grain === "day") {
    return fmtLocal(lego.end_ts - 1).slice(0, 10);
  }
  return fmtLocal(lego.end_ts);
}

function viewCmdForLego(coord: string): string {
  return `engram ${coord}`;
}

function viewCmdForNote(natural_id: string): string {
  return `engram ${natural_id}`;
}

function buildSources(events: RawEventRow[]): string {
  const counts: Record<string, number> = {};
  for (const e of events) counts[e.source] = (counts[e.source] ?? 0) + 1;
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return "(none)";
  return entries.map(([s, n]) => `${s} ${n}`).join(" · ");
}

function buildActors(events: RawEventRow[]): string[] {
  const counts: Record<string, number> = {};
  for (const e of events) {
    for (const s of e.subjects) {
      counts[s.id] = (counts[s.id] ?? 0) + 1;
    }
  }
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return entries.map(([id]) => id);
}

function summarizeNote(n: PriorNote): string {
  const s = (n.text ?? "").replace(/\s+/g, " ").trim();
  return s.length > 80 ? s.slice(0, 79) + "…" : s;
}

// Flat chronological view of what actually happened inside a day/week lego.
// Interleaves child narrative units (session or day summaries) with the
// concrete raw events an agent normally has to query separately:
//   - git commits (message)
//   - gmail subjects
//   - calendar event titles
// Excludes claude events — those are what the session narratives already
// compress; surfacing them here would double-count and bloat the list.
function buildTimeline(
  db: Database,
  lego: Lego,
  children: Lego[],
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];

  // Narrative children: sessions on a day, days on a week.
  for (const c of children) {
    entries.push({
      ts: c.start_ts,
      when: fmtLocal(c.start_ts),
      source: c.grain,
      coord: c.coord,
      summary: c.summary ?? "",
    });
  }

  // Concrete raw events from discrete sources. `limit: 10000` is sized for
  // a week's worth of gmail/git/calendar traffic, which is small — this is
  // not the claude firehose.
  const rawEvents = getRawEventsForDisplay(db, {
    since: lego.start_ts,
    until: lego.end_ts,
    limit: 10000,
  });
  for (const e of rawEvents) {
    if (e.source !== "git" && e.source !== "gmail" && e.source !== "calendar") continue;
    const summary = deriveRawSummary(e);
    if (!summary) continue;
    entries.push({
      ts: e.ts,
      when: fmtLocal(e.ts),
      source: e.source,
      summary,
    });
  }

  entries.sort((a, b) => a.ts - b.ts);
  return entries;
}

export interface BuildCompactOpts {
  is_fallback?: boolean;
  fallback_note?: string;
  include_ticks?: boolean;
  include_timeline?: boolean;
}

export function buildCompactLegoView(
  data: { lego: Lego; children: Lego[]; parent?: Lego; prev?: Lego; next?: Lego; event_ids: string[] },
  db: Database,
  opts: BuildCompactOpts = {},
): CompactLegoView {
  const now = nowSeconds();
  const lego = data.lego;

  // Pull events once — used for sources, actors, and cite.
  const events = getRawEventsForDisplay(db, {
    since: lego.start_ts,
    until: lego.end_ts,
    limit: 2000,
  });

  const cite = events.slice(0, 5).map((e) => shortIdOf({ id: e.id }));

  const actors = buildActors(events);

  const parent: CompactLegoRef | null = data.parent
    ? {
        coord: data.parent.coord,
        summary: data.parent.summary ?? "",
        view: viewCmdForLego(data.parent.coord),
      }
    : null;

  const allChildren = data.children;
  const visibleChildren = allChildren;

  const children: CompactLegoRef[] = visibleChildren.map((c) => ({
    coord: c.coord,
    summary: c.summary ?? "",
    view: viewCmdForLego(c.coord),
  }));

  const neighbors = {
    prev: data.prev
      ? {
          coord: data.prev.coord,
          summary: data.prev.summary ?? "",
          view: viewCmdForLego(data.prev.coord),
        }
      : null,
    next: data.next
      ? {
          coord: data.next.coord,
          summary: data.next.summary ?? "",
          view: viewCmdForLego(data.next.coord),
        }
      : null,
  };

  const priorRaw = getPriorNotesForLego(db, lego);
  const prior_notes: CompactPriorNote[] = priorRaw.map((n) => ({
    id: n.id,
    type: n.type,
    summary: summarizeNote(n),
    when: fmtAgo(n.ts, now),
    refs_count: n.refs.length,
    view: viewCmdForNote(n.id),
  }));

  const whenRel = fmtAgo(lego.end_ts, now);
  const whenAbs = whenAbsolute(lego);

  const view: CompactLegoView = {
    coord: lego.coord,
    when: `${whenRel} · ${whenAbs}`,
    when_relative: whenRel,
    when_absolute: whenAbs,
    summary: lego.summary ?? "",
    content: lego.content ?? "",
    shape: {
      events: countDisplayableEventsForLego(db, lego),
      children_count: data.children.length,
      sources: buildSources(events),
    },
    actors,
    cite,
    parent,
    children,
    neighbors,
    prior_notes,
    more: {
      full: `engram ${lego.coord} --full`,
      raw_events: `engram raw --since ${lego.start_ts} --until ${lego.end_ts}`,
      timeline: `engram ${lego.coord} --timeline`,
    },
  };

  if (opts.is_fallback && opts.fallback_note) {
    view.note = opts.fallback_note;
  }

  if (lego.state === "dirty") {
    view.stale = true;
  }

  if (opts.include_timeline && (lego.grain === "day" || lego.grain === "week")) {
    view.timeline = buildTimeline(db, lego, allChildren);
  }

  return view;
}

// Re-export helpers used by callers
export {
  getChildLegos,
  getParentLego,
  getPrevLego,
  getNextLego,
  getEventIdsForLego,
};
