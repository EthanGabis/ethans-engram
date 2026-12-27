// Stateless derivers for the ERP workspace shell.
//
// These read the event log to synthesize the three workspace-header fields
// (session_id, breadcrumb, alerts) without ever writing. The source of
// truth is `raw_events` — agent_read events are auto-logged; all functions
// gracefully handle the empty case.

import type { Database } from "bun:sqlite";
import { nowSeconds } from "../clock";
import { getLego, getLatestLego, getEventIdsForLego } from "../db";
import type { WorkspaceAction, WorkspaceAlert, WorkspaceReciprocity } from "./workspace";
export type { WorkspaceReciprocity };
import { resolveToken, resolveGrainAlias } from "./token";
import { NOTE_TYPES } from "../events/predicates";

// 15-minute window for session identity — the same inactivity gap used by
// the session grouper. If no agent event exists within the window, we mint
// a fresh session id from the current ts.
const SESSION_WINDOW_SEC = 15 * 60;

/** Convert a unix timestamp to a short base-36 id: `s_<ts36>`. */
function shortId(prefix: "s" | "n" | "r", ts: number): string {
  return `${prefix}_${Math.floor(ts).toString(36)}`;
}

/**
 * The agent's session id from the event log: `payload.session_id` of the newest agent event in
 * the last 15 minutes. Events without that field use their `natural_id`. An empty window gives a
 * new `s_<ts36>`.
 *
 * Never writes. Each read is logged as an agent_read event, so later calls in the same window
 * return the same id.
 */
export function deriveSessionId(db: Database): string {
  const cutoff = nowSeconds() - SESSION_WINDOW_SEC;
  const row = db
    .query(
      `SELECT natural_id, json_extract(payload, '$.session_id') AS sid
       FROM raw_events
       WHERE source = 'agent' AND ts >= ?
       ORDER BY ts DESC LIMIT 1`,
    )
    .get(cutoff) as { natural_id: string | null; sid: string | null } | undefined;
  if (row?.sid) return row.sid;
  if (row?.natural_id) return row.natural_id;
  return shortId("s", nowSeconds());
}

/**
 * The breadcrumb trail: the last 5 `agent_read` events of the current session as readable
 * strings (e.g. `"today"`, `"search engram"`). Events without a `session_id` are included.
 *
 * Returns `[]` when no agent_read events match.
 */
export function deriveBreadcrumb(db: Database, sessionId: string): string[] {
  const cutoff = nowSeconds() - SESSION_WINDOW_SEC;
  const rows = db
    .query(
      `SELECT payload FROM raw_events
       WHERE source = 'agent' AND type = 'agent_read' AND ts >= ?
         AND (json_extract(payload, '$.session_id') = ?
              OR json_extract(payload, '$.session_id') IS NULL)
       ORDER BY ts DESC LIMIT 5`,
    )
    .all(cutoff, sessionId) as Array<{ payload: string }>;
  if (rows.length === 0) return [];

  // Reverse so oldest-first reads like a trail, not a stack.
  const trail: string[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const entry = rows[i];
    if (!entry) continue;
    try {
      const p = JSON.parse(entry.payload) as {
        cmd?: string;
        args?: unknown;
        label?: string;
      };
      if (p.label) {
        trail.push(p.label);
        continue;
      }
      if (p.cmd) {
        const argsStr = renderArgs(p.args);
        const label = `${p.cmd} ${argsStr}`.replace(/\s+/g, " ").trim().slice(0, 40);
        trail.push(label);
        continue;
      }
      // Unknown shape — fall back to raw stringify, trimmed.
      trail.push("(read)");
    } catch {
      trail.push("(read)");
    }
  }
  return trail;
}

function renderArgs(args: unknown): string {
  if (!args) return "";
  if (typeof args === "string") return args;
  if (Array.isArray(args)) return args.map(String).join(" ");
  return "";
}

/** The workspace alerts. The only source is the number of dirty legos; a count of 0 gives `[]`. */
export function computeAlerts(db: Database): WorkspaceAlert[] {
  const alerts: WorkspaceAlert[] = [];

  const dirtyRow = db
    .query(`SELECT COUNT(*) AS n FROM legos WHERE state = 'dirty'`)
    .get() as { n: number } | undefined;
  const dirtyCount = dirtyRow?.n ?? 0;
  if (dirtyCount > 0) {
    alerts.push({
      severity: "warn",
      text: `${dirtyCount} stale lego${dirtyCount === 1 ? "" : "s"} — run \`engram dirty\` to list`,
    });
  }

  return alerts;
}

/**
 * Reads and deposits in the last 15 minutes. With `sessionId`, only that session (plus events
 * that have no `session_id`); without it, all sessions.
 */
export function deriveReciprocity(db: Database, sessionId?: string): WorkspaceReciprocity {
  const now = nowSeconds();
  const readCutoff = now - 900;
  const excludeCurrent = now - 2; // this invocation's agent_read is within the last 2s
  if (sessionId) {
    const reads = (db.query(
      `SELECT COUNT(*) as n FROM raw_events
       WHERE source='agent' AND type='agent_read' AND ts >= ? AND ts < ?
         AND (json_extract(payload, '$.session_id') = ?
              OR json_extract(payload, '$.session_id') IS NULL)`
    ).get(readCutoff, excludeCurrent, sessionId) as { n: number }).n;
    const deposits = (db.query(
      `SELECT COUNT(*) as n FROM raw_events
       WHERE source='agent' AND type LIKE 'note_%' AND ts >= ? AND ts < ?
         AND (json_extract(payload, '$.session_id') = ?
              OR json_extract(payload, '$.session_id') IS NULL)`
    ).get(readCutoff, excludeCurrent, sessionId) as { n: number }).n;
    return { reads, deposits };
  }
  const reads = (db.query(
    `SELECT COUNT(*) as n FROM raw_events WHERE source='agent' AND type='agent_read' AND ts >= ? AND ts < ?`
  ).get(readCutoff, excludeCurrent) as { n: number }).n;
  const deposits = (db.query(
    `SELECT COUNT(*) as n FROM raw_events WHERE source='agent' AND type LIKE 'note_%' AND ts >= ? AND ts < ?`
  ).get(readCutoff, excludeCurrent) as { n: number }).n;
  return { reads, deposits };
}

/**
 * Same logic as deriveHomeActions but takes already-computed alerts and
 * reciprocity — lets HOME render reuse the values it already fetched for
 * the screen header instead of re-running 2 COUNT queries.
 */
export function deriveHomeActionsFromState(
  alerts: WorkspaceAlert[],
  reciprocity: WorkspaceReciprocity,
): WorkspaceAction[] {
  const base: WorkspaceAction[] = [
    { name: "TODAY",  hint: "engram today",                                                  cmd: "engram today" },
    { name: "WEEK",   hint: "engram week",                                                   cmd: "engram week" },
    { name: "SEARCH", hint: 'engram search "X"',                                             cmd: "engram search" },
    { name: "SKILL",  hint: "engram skill",                                                  cmd: "engram skill" },
    { name: "WRITE",  hint: 'engram decision|observation|report "text" (refs auto-captured)', cmd: "engram decision" },
  ];
  if (alerts.some((a) => a.severity === "warn" && /stale/i.test(a.text))) {
    base.push({ name: "NARRATE", hint: "engram narrate (force re-narration now)", cmd: "engram narrate" });
  }
  if (reciprocity.reads > 0 && reciprocity.deposits === 0) {
    base.push({ name: "DEPOSIT", hint: 'engram report "..."', cmd: "engram report" });
  }
  return base;
}

export function deriveHomeActions(db: Database): WorkspaceAction[] {
  return deriveHomeActionsFromState(computeAlerts(db), deriveReciprocity(db));
}

/**
 * What the agent read last: the event_ids of that lego and its coord, so a write can report
 * "3 refs auto-captured from your read of X".
 *
 * Only lego reads count (`payload.kind = 'lego_read'` or no kind); search and coverage do not
 * point at one place. Events of other sessions are skipped, events without a session id are not.
 *
 * Returns `{event_ids: [], source_coord: null}` when the last 15 minutes have no usable read.
 */
export function getLastReadContext(db: Database, sessionId?: string): {
  event_ids: string[];
  source_coord: string | null;
} {
  // Look back through the last 10 agent_reads and take the first that resolves to a lego. A reader
  // often runs other commands (coverage, search) between two reads. The SQL drops those by kind;
  // the check after the loop covers events that have no `kind`.
  const sql = sessionId
    ? `
        SELECT payload FROM raw_events
        WHERE source = 'agent' AND type = 'agent_read'
          AND ts >= ?
          AND (json_extract(payload, '$.session_id') = ?
               OR json_extract(payload, '$.session_id') IS NULL)
          AND (json_extract(payload, '$.kind') = 'lego_read'
               OR json_extract(payload, '$.kind') IS NULL)
        ORDER BY ts DESC LIMIT 10
      `
    : `
        SELECT payload FROM raw_events
        WHERE source = 'agent' AND type = 'agent_read'
          AND ts >= ?
          AND (json_extract(payload, '$.kind') = 'lego_read'
               OR json_extract(payload, '$.kind') IS NULL)
        ORDER BY ts DESC LIMIT 10
      `;
  const rows = sessionId
    ? db.query(sql).all(nowSeconds() - 900, sessionId) as Array<{ payload: string }>
    : db.query(sql).all(nowSeconds() - 900) as Array<{ payload: string }>;

  const WRITE_CMDS = new Set(["note", ...NOTE_TYPES]);

  for (const row of rows) {
    let p: { cmd?: string; args?: unknown };
    try {
      p = JSON.parse(row.payload);
    } catch {
      continue;
    }

    const cmd = p.cmd ?? "";
    if (WRITE_CMDS.has(cmd)) continue;

    const token = cmd || (Array.isArray(p.args) && p.args.length > 0 ? String(p.args[0]) : "");
    if (!token) continue;

    const resolved = resolveToken(token);
    let grain: "session" | "day" | "week" | null = null;
    let requestedCoord: string | null = null;
    if (resolved) {
      grain = resolved.grain;
      requestedCoord = resolved.coord;
    } else {
      grain = resolveGrainAlias(token);
    }
    if (!grain) continue;

    let lego = requestedCoord ? getLego(db, requestedCoord) : null;
    if (!lego) lego = getLatestLego(db, grain);
    if (!lego) continue;

    return {
      event_ids: getEventIdsForLego(db, lego, 50),
      source_coord: lego.coord,
    };
  }

  return { event_ids: [], source_coord: null };
}

