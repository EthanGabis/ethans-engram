// `engram snapshot` — ~1500-token briefing of recent activity.
//
// Invoked by Claude Code SessionStart + PreCompact hooks. Unlike other
// engram commands, snapshot always emits text-by-default (even when piped),
// because Claude Code captures stdout. Three modes:
//   (none)       → plain text  (default — what hooks get)
//   --hook-json  → {"context": "<escaped text>"}  (Claude Code hook envelope)
//   --json       → {"ok": true, "data": {...}}    (structured consumers)
//
// Separation of concerns:
//   snapshot.ts        → queries + data assembly only, no formatting
//   snapshot-render.ts → pure text formatting, no DB, no clock calls

import { runningDaemonPid } from "../../daemon-lock";
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Lego } from "../../types";
import {
  getLatestLego,
  getLego,
  getLegosByGrain,
  getDirtyLegos,
  getLastPollTs,
} from "../../db";
import { fmtLocal } from "../../clock";
import { dayCoord, weekCoord } from "../token";
import { dayCoordToTsRange } from "../../grouper/day";
import { weekCoordToTsRange } from "../../grouper/week";
import { buildCompactLegoView, type TimelineEntry } from "../compact-view";
import { showLegoData } from "./snapshot-helpers";
import type { FilterRuleMatch } from "../../config";
import { listPendingCandidates } from "./pending-review";

export interface SnapshotData {
  prior_week:
    | { coord: string; summary: string }
    | null;
  current_week:
    | { coord: string; summary: string; content: string }
    | null;
  today:
    | {
        coord: string;
        summary: string;
        content: string;
        timeline: TimelineEntry[];
        pending?: boolean;
      }
    | null;
  yesterday:
    | { coord: string; summary: string; content: string }
    | null;
  older_days: Array<{ coord: string; summary: string; when: string }>;
  recent_notes: Array<{
    id: string;
    type: string;
    text: string;
    ts: number;
    when: string;
  }>;
  hot_subjects: Array<{ display: string; kind: string; count: number }>;
  pending_reviews: Array<{
    source: string;
    conversation_key: string;
    display: string;
    received_count: number;
    sample_subject: string | null;
    last_seen_ts: number;
    match: FilterRuleMatch;
  }>;
  freshness: {
    daemon_running: boolean;
    last_poll_ts: number | null;
    last_poll_iso: string | null;
    dirty_count: number;
  };
  empty: boolean;
}

function latestPollTs(db: Database): number | null {
  const sources = ["claude", "git", "gmail", "calendar"];
  let latest: number | null = null;
  for (const s of sources) {
    const ts = getLastPollTs(db, s);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}

function priorDayCoord(coord: string): string | null {
  const range = dayCoordToTsRange(coord);
  if (!range) return null;
  return dayCoord(range.start - 1);
}

function priorWeekCoord(coord: string): string | null {
  const range = weekCoordToTsRange(coord);
  if (!range) return null;
  return weekCoord(range.start - 1);
}

function buildTodayTimeline(db: Database, lego: Lego): TimelineEntry[] {
  const data = showLegoData(db, lego);
  const view = buildCompactLegoView(data, db, { include_timeline: true });
  return view.timeline ?? [];
}

function loadRecentNotes(
  db: Database,
  now: number,
  limit = 5,
): SnapshotData["recent_notes"] {
  const rows = db
    .query(
      `SELECT id, natural_id, type, ts, payload
       FROM raw_events
       WHERE source = 'agent' AND type LIKE 'note_%'
       ORDER BY ts DESC LIMIT ?`,
    )
    .all(limit) as Array<{
    id: number;
    natural_id: string;
    type: string;
    ts: number;
    payload: string;
  }>;

  return rows.map((r) => {
    let text = "";
    try {
      const p = JSON.parse(r.payload) as { text?: string };
      text = p.text ?? "";
    } catch {
      // bad payload — leave text empty
    }
    return {
      id: r.natural_id,
      type: r.type.replace(/^note_/, ""),
      text,
      ts: r.ts,
      when: fmtAgoPure(r.ts, now),
    };
  });
}

// Local fmtAgo that accepts an explicit `now` so the data builder is
// deterministic when tests pass a fixed `now`. Mirrors src/clock.ts fmtAgo.
function fmtAgoPure(ts: number, now: number): string {
  const delta = now - ts;
  if (delta < 60) return "just now";
  let s = Math.abs(Math.round(delta));
  const days = Math.floor(s / 86400);
  s -= days * 86400;
  const hours = Math.floor(s / 3600);
  s -= hours * 3600;
  const mins = Math.floor(s / 60);
  s -= mins * 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins && !days) parts.push(`${mins}m`);
  if (s && !days && !hours) parts.push(`${s}s`);
  if (parts.length === 0) parts.push("0s");
  return parts.slice(0, 2).join("") + " ago";
}

function loadHotSubjects(
  db: Database,
  now: number,
): SnapshotData["hot_subjects"] {
  const since = now - 7 * 86400;
  const rows = db
    .query(
      `SELECT es.subject_id AS id, es.subject_kind AS kind, COUNT(*) AS n
       FROM event_subjects es
       JOIN raw_events r ON r.id = es.event_id
       WHERE r.ts >= ? AND r.type NOT IN ('agent_read')
       GROUP BY es.subject_id, es.subject_kind
       ORDER BY n DESC LIMIT 3`,
    )
    .all(since) as Array<{ id: string; kind: string; n: number }>;
  return rows.map((r) => ({ display: r.id, kind: r.kind, count: r.n }));
}

function isEmptyDb(db: Database): boolean {
  const weekCount = getLegosByGrain(db, "week", { limit: 1 }).length;
  if (weekCount > 0) return false;
  const dayCount = getLegosByGrain(db, "day", { limit: 1 }).length;
  if (dayCount > 0) return false;
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM raw_events WHERE type NOT IN ('agent_read')`,
    )
    .get() as { n: number };
  return row.n === 0;
}

export function buildSnapshotData(db: Database, now: number): SnapshotData {
  const daemon_running = runningDaemonPid() !== null;
  const last_poll_ts = latestPollTs(db);
  const dirty_count = getDirtyLegos(db).length;
  const freshness: SnapshotData["freshness"] = {
    daemon_running,
    last_poll_ts,
    last_poll_iso: last_poll_ts ? fmtLocal(last_poll_ts) : null,
    dirty_count,
  };

  const empty = isEmptyDb(db);
  if (empty) {
    return {
      prior_week: null,
      current_week: null,
      today: null,
      yesterday: null,
      older_days: [],
      recent_notes: [],
      hot_subjects: [],
      pending_reviews: [],
      freshness,
      empty: true,
    };
  }

  // ----- weeks -----
  const currentWeekCoord = weekCoord(now);
  const currentWeekLego = getLego(db, currentWeekCoord);
  const current_week = currentWeekLego
    ? {
        coord: currentWeekLego.coord,
        summary: currentWeekLego.summary ?? "",
        content: currentWeekLego.content ?? "",
      }
    : null;

  const priorCoord = priorWeekCoord(currentWeekCoord);
  const priorWeekLego = priorCoord ? getLego(db, priorCoord) : undefined;
  let prior_week: SnapshotData["prior_week"] = null;
  if (priorWeekLego) {
    prior_week = {
      coord: priorWeekLego.coord,
      summary: priorWeekLego.summary ?? "",
    };
  } else if (!current_week) {
    // Fall back to the most recent week lego in the DB — covers cases where
    // the current week never got a lego row (pre-narration, sparse data).
    const latestWeek = getLatestLego(db, "week");
    if (latestWeek) {
      prior_week = {
        coord: latestWeek.coord,
        summary: latestWeek.summary ?? "",
      };
    }
  }

  // ----- days -----
  const todayCoord = dayCoord(now);
  const todayLego = getLego(db, todayCoord);
  let today: SnapshotData["today"];
  if (todayLego) {
    today = {
      coord: todayLego.coord,
      summary: todayLego.summary ?? "",
      content: todayLego.content ?? "",
      timeline: buildTodayTimeline(db, todayLego),
    };
    // A day lego that exists but hasn't been narrated yet gets a `pending`
    // marker so the renderer can call it out for the agent.
    if (todayLego.state !== "done" && (todayLego.content ?? "").trim() === "") {
      today.pending = true;
    }
  } else {
    // No lego at all for today — still emit a row with a `pending` marker
    // so the agent knows today's data is just not yet narrated (rather than
    // thinking the window ends at yesterday).
    today = {
      coord: todayCoord,
      summary: "",
      content: "",
      timeline: [],
      pending: true,
    };
  }

  const yesterdayCoord = priorDayCoord(todayCoord);
  const yesterdayLego = yesterdayCoord ? getLego(db, yesterdayCoord) : undefined;
  const yesterday = yesterdayLego
    ? {
        coord: yesterdayLego.coord,
        summary: yesterdayLego.summary ?? "",
        content: yesterdayLego.content ?? "",
      }
    : null;

  const older_days: SnapshotData["older_days"] = [];
  let cursor = yesterdayCoord;
  for (let i = 0; i < 3 && cursor; i++) {
    const nextCoord = priorDayCoord(cursor);
    if (!nextCoord) break;
    cursor = nextCoord;
    const lego = getLego(db, cursor);
    if (!lego) continue;
    older_days.push({
      coord: lego.coord,
      summary: lego.summary ?? "",
      when: `${i + 2}d ago`,
    });
  }

  const recent_notes = loadRecentNotes(db, now, 5);
  const hot_subjects = loadHotSubjects(db, now);
  const pending_reviews = loadPendingReviews(db, now);

  return {
    prior_week,
    current_week,
    today,
    yesterday,
    older_days,
    recent_notes,
    hot_subjects,
    pending_reviews,
    freshness,
    empty: false,
  };
}

// ---------------------------------------------------------------------------
// PENDING REVIEW — drift-surfaced senders the user hasn't filtered or
// dismissed yet. Computed on demand per snapshot; persisted state lives in
// config (filter_rules + filter_dismissed), not the snapshot.
// Capped at 3 per Task 7.5 invariant 1.
// ---------------------------------------------------------------------------

const PENDING_REVIEW_CAP = 3;

function loadPendingReviews(
  db: Database,
  now: number,
): SnapshotData["pending_reviews"] {
  try {
    // listPendingCandidates is the shared source of truth — the same ordered,
    // name-resolved list filter-decide matches against — so a name in this
    // briefing is exactly the name the hide-command accepts. Cap to the top
    // few for the briefing.
    return listPendingCandidates(db, now)
      .slice(0, PENDING_REVIEW_CAP)
      .map((c) => ({
        source: c.source,
        conversation_key: c.conversation_key,
        display: c.display,
        received_count: c.received_count,
        sample_subject: c.sample_subject,
        last_seen_ts: c.last_seen_ts,
        match: c.match,
      }));
  } catch (err) {
    // Drift surfacing is best-effort. If the helper or config throws, log
    // through stderr but never break snapshot rendering — hooks treat the
    // snapshot as the system's heartbeat.
    process.stderr.write(
      `snapshot: pending_reviews skipped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return [];
  }
}
