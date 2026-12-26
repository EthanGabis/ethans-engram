// Event drill-down — what the agent sees when they type `engram e85` or
// `engram <natural_id>`. Walks the graph in both directions: refs (this
// note's citations) and cited_by (notes that cite this event). Also
// reports the smallest containing lego so the agent can jump back up
// into context.

import type { Database } from "bun:sqlite";
import {
  shortIdOf,
  getEventByNaturalId,
  getNotesCitingEvent,
  getContainerLego,
  type RawEventRow,
} from "../db";
import { fmtAgo, fmtLocal, nowSeconds } from "../clock";
import { legoToDateCoord } from "../render/tree-coord";

export interface EventRef {
  id: string;
  source: string;
  snippet: string;
  when: string;
  view: string;
}

export interface EventCitedBy {
  id: string;
  type: string;
  summary: string;
  when: string;
  view: string;
}

export interface EventContainer {
  coord: string;
  summary: string;
  view: string;
}

export interface EventDrilldownView {
  id: string;
  short_id?: string;
  natural_id: string;
  source: string;
  type: string;
  ts: number;
  payload: unknown;
  when: string;
  container: EventContainer | null;
  refs?: EventRef[];
  cited_by: EventCitedBy[];
}

const PAYLOAD_TRIM_CHARS = 4000;

function trimPayload(p: unknown): unknown {
  if (typeof p === "string") {
    return p.length > PAYLOAD_TRIM_CHARS ? p.slice(0, PAYLOAD_TRIM_CHARS) + "…" : p;
  }
  if (!p || typeof p !== "object") return p;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > PAYLOAD_TRIM_CHARS) {
      out[k] = v.slice(0, PAYLOAD_TRIM_CHARS) + "…";
    } else {
      out[k] = v;
    }
  }
  return out;
}

function snippetFromRow(row: RawEventRow): string {
  const p = row.payload as Record<string, unknown>;
  const candidates = [p?.text, p?.message, p?.subject, p?.summary];
  for (const c of candidates) {
    if (typeof c === "string") {
      const clean = c.replace(/\s+/g, " ").trim();
      return clean.length > 80 ? clean.slice(0, 79) + "…" : clean;
    }
  }
  return `${row.source}:${row.type}`;
}

function noteSummary(text: string): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > 80 ? clean.slice(0, 79) + "…" : clean;
}

export function buildEventDrilldown(row: RawEventRow, db: Database): EventDrilldownView {
  const now = nowSeconds();
  const isAgent = row.source === "agent";
  const short = isAgent ? undefined : shortIdOf({ id: row.id });
  const displayId = isAgent ? row.natural_id : (short ?? row.natural_id);

  const container = getContainerLego(db, row.ts);

  let refs: EventRef[] | undefined;
  if (isAgent && row.references && row.references.length > 0) {
    refs = [];
    for (const natId of row.references) {
      const ref = getEventByNaturalId(db, natId);
      if (!ref) {
        // Missing — still surface the pointer so the agent knows.
        refs.push({
          id: natId,
          source: "(missing)",
          snippet: "(referenced event not found in DB)",
          when: "",
          view: `engram ${natId}`,
        });
        continue;
      }
      const refIsAgent = ref.source === "agent";
      const refId = refIsAgent ? ref.natural_id : shortIdOf({ id: ref.id });
      refs.push({
        id: refId,
        source: ref.source,
        snippet: snippetFromRow(ref),
        when: fmtAgo(ref.ts, now),
        view: `engram ${refId}`,
      });
    }
  }

  const citedByRaw = getNotesCitingEvent(db, row.natural_id);
  const cited_by: EventCitedBy[] = citedByRaw.map((n) => ({
    id: n.id,
    type: n.type,
    summary: noteSummary(n.text),
    when: fmtAgo(n.ts, now),
    view: `engram ${n.id}`,
  }));

  const view: EventDrilldownView = {
    id: displayId,
    natural_id: row.natural_id,
    source: row.source,
    type: row.type,
    ts: row.ts,
    payload: trimPayload(row.payload),
    when: `${fmtAgo(row.ts, now)} · ${fmtLocal(row.ts, { withSeconds: true })}`,
    container: container
      ? {
          // Show the STABLE positional date-coord, never the raw (now content-addressed)
          // cluster coord — keeps agent-facing output free of opaque internal keys while
          // staying a runnable command. Matches what search/note already emit.
          coord: legoToDateCoord(db, container.coord) ?? container.coord,
          summary: container.summary ?? "",
          view: `engram ${legoToDateCoord(db, container.coord) ?? container.coord}`,
        }
      : null,
    cited_by,
  };
  if (short) view.short_id = short;
  if (refs) view.refs = refs;
  return view;
}
