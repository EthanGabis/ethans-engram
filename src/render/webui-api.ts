// Read-only HTTP endpoints for the web GUI in engram-monitor/. `engram serve` mounts them before the
// generic /api/<verb> router. Every text is passed through redact(). It is safe to poll while the
// daemon writes: WAL gives each SELECT a consistent snapshot.
//
// Endpoints:
//   GET /api/root                     → {ok, coord}  the latest week as a date-coord (where the GUI roots)
//   GET /api/skeleton?coord=&max=     → {ok, tree}   whole-tree STRUCTURE (no text) for layout
//   GET /api/tree?coord=&depth=       → {ok, tree}   lazy node text (depth-capped)
//   GET /api/view?coord=              → {ok, text}   the real cited unified view (redacted)
//   GET /api/progress                 → {ok, perGrain, overall}   live build progress (two counters)
//   GET /api/new-nodes?since=<uts>    → {ok, nodes, cursor}   nodes narrated since the cursor (tree-grow feed)
//   GET /api/daemon-status            → {ok, running, pid, uptimeSec, watermarks}   observe the catchup

import type { Database } from "bun:sqlite";
import { lookup, legoCoordToDate, legoToDateCoord } from "./tree-coord";
import { redact } from "./redact";
import { renderTreeView } from "./tree-view";
import { handleSnapshot } from "../verbs/handlers";
import { getRawEventsForDisplay } from "../db";
import { connectorMap } from "../connectors";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, statSync } from "node:fs";

const J = (obj: unknown): Response =>
  new Response(JSON.stringify(obj), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const clean = (s: string | null): string =>
  redact((s ?? "").replace(/\s+/g, " ").trim());

// Render ONE raw event to human prose via its source's connector renderer.
// Caller wraps in clean() (= redact + whitespace) — the privacy water filter.
function renderOneEvent(ev: any, ctx: any): string {
  try {
    const r = connectorMap[ev.source]?.render;
    const detail = r ? r(ev, ctx) : "";
    return detail || ev.type;
  } catch { return ev.type; }
}

function childCoord(parentCoord: string, parentGrain: string, child: { coord: string }, i: number): string {
  return parentGrain === "week" ? (legoCoordToDate(child.coord) ?? child.coord) : `${parentCoord}.${i + 1}`;
}

/** The ids of the atom's events. Its time window is not enough: a parallel conversation has events
 *  in the same window. Null for an atom without stored ids. */
function atomEventIds(db: Database, coord: string): number[] | null {
  const row = db.query("SELECT stats FROM legos WHERE coord = ?").get(coord) as { stats: string | null } | null;
  const ids = JSON.parse(row?.stats || "{}").event_ids;
  return Array.isArray(ids) && ids.length > 0 ? ids : null;
}

// depth-capped node + text (default 1 = node + immediate children). childCount reported
// even at the truncation boundary so the client knows a node is navigable before loading.
function buildTree(db: Database, coord: string, depth = 0, maxDepth = 1): any {
  const r = lookup(db, coord);
  if (!r) return null;
  const node = r.node;
  const rawKids = r.children || [];
  const childCount = rawKids.length;
  const kids = depth < maxDepth
    ? rawKids.map((c: any, i: number) => buildTree(db, childCoord(coord, node.grain, c, i), depth + 1, maxDepth)).filter(Boolean)
    : [];
  const n = kids.length === 0 ? (childCount === 0 ? 1 : childCount) : kids.reduce((a: number, k: any) => a + k.n, 0);
  // ATOM raw data (panel-only): the displayable raw events the atom narrated from. Only for the
  // directly-requested atom (depth 0) — child atoms inside a parent's view stay summaries. Each body
  // is redacted via clean(). Atoms stay leaves (childCount unchanged) — this never enters the tree.
  let events: any[] | undefined, eventsTruncated = false;
  const eventIds = depth === 0 && node.grain === "atom" ? atomEventIds(db, node.coord) : null;
  if (depth === 0 && node.grain === "atom") {
    const which = eventIds ? { ids: eventIds } : { since: node.start_ts, until: node.end_ts };
    const rows = getRawEventsForDisplay(db, { ...which, asc: true, limit: 200 });
    eventsTruncated = rows.length >= 200;
    events = rows.map((ev) => ({
      id: ev.id, source: ev.source, type: ev.type, ts: ev.ts,
      body: clean(renderOneEvent(ev, {})),
    }));
  }
  // Compression stat (panel-only, depth-0): total raw payload chars of the atom's events, or of this
  // node's time window — the "distilled X → Y chars (×N)" bar. Window is ts>=start AND
  // ts<=end (inclusive end, matching the atom events query — a single-event atom
  // has start_ts === end_ts). Superseded rows excluded when the column exists.
  let rawChars: number | undefined;
  if (eventIds) {
    rawChars = (db.query("SELECT COALESCE(SUM(LENGTH(payload)),0) c FROM raw_events WHERE id IN (SELECT value FROM json_each(?)) AND COALESCE(superseded,0)=0").get(JSON.stringify(eventIds)) as { c: number }).c;
  } else if (depth === 0) {
    try {
      rawChars = (db.query("SELECT COALESCE(SUM(LENGTH(payload)),0) c FROM raw_events WHERE ts >= ? AND ts <= ? AND COALESCE(superseded,0)=0").get(node.start_ts, node.end_ts) as any)?.c ?? 0;
    } catch {
      try { rawChars = (db.query("SELECT COALESCE(SUM(LENGTH(payload)),0) c FROM raw_events WHERE ts >= ? AND ts <= ?").get(node.start_ts, node.end_ts) as any)?.c ?? 0; } catch { /* stat is optional */ }
    }
  }
  return {
    coord, grain: node.grain, n, childCount,
    truncated: depth >= maxDepth && childCount > 0,
    ts: node.start_ts, end_ts: node.end_ts,
    summary: clean(node.summary),
    content: childCount === 0 ? clean(node.content || node.summary) : clean(node.content),
    children: kids,
    ...(events ? { events, eventsTruncated } : {}),
    ...(rawChars !== undefined ? { rawChars } : {}),
  };
}

// whole-tree STRUCTURE only (coord, grain, mass, counts, time, dominant source) — no
// narrative text, so it loads fast for the full week. Source per node: atoms carry their
// own (stats.source); a cluster takes its atoms' dominant source.
function skel(db: Database, coord: string, depth = 0, max = 9): any {
  const r = lookup(db, coord);
  if (!r) return null;
  const node = r.node;
  const rawKids = r.children || [];
  const kids = depth < max
    ? rawKids.map((c: any, i: number) => skel(db, childCoord(coord, node.grain, c, i), depth + 1, max)).filter(Boolean)
    : [];
  const n = kids.length ? kids.reduce((a: number, k: any) => a + k.n, 0) : (rawKids.length || 1);
  const slen = (node.summary || node.content || "").length;
  const counts: Record<string, number> = {};
  if (node.grain === "atom") {
    try {
      const row: any = db.query("SELECT stats FROM legos WHERE coord = ?").get(node.coord);
      const s = row && JSON.parse(row.stats || "{}").source;
      if (s) counts[s] = 1;
    } catch { /* no stats */ }
  } else for (const k of kids) for (const s in (k._counts || {})) counts[s] = (counts[s] || 0) + k._counts[s];
  const src = Object.keys(counts).sort((a, b) => counts[b]! - counts[a]!)[0] || null;
  // lc = the LEGO coord (stable identity). `coord` (date-coord) is positional and shifts as
  // siblings finish; the tree-grow feed joins to this layout by lc, never by date-coord.
  const stRow = db.query("SELECT state FROM legos WHERE coord = ? LIMIT 1").get(node.coord) as { state?: string } | null;
  return { coord, lc: node.coord, grain: node.grain, state: stRow?.state ?? "", n, childCount: rawKids.length, slen, ts: node.start_ts, end_ts: node.end_ts, src, _counts: counts, children: kids };
}

// ALL-STATES walk (for ONE week, the "active" one): includes NOT-yet-narrated atoms/clusters so the UI
// can render them as ghosts that form (vortex → ignite → bloom). Walks parent_coord (any state). Days/weeks
// get their date-coord (cheap, navigable + drives the day ignite); atoms/clusters key by lc (lego coord).
function skelAll(db: Database, weekCoord: string, max = 9): any {
  const wk = lookup(db, weekCoord);
  if (!wk) return null;
  const walk = (legoCoord: string, depth: number): any => {
    const row: any = db.query("SELECT coord, grain, state, start_ts, end_ts, summary, content, stats FROM legos WHERE coord = ? LIMIT 1").get(legoCoord);
    if (!row) return null;
    // week→days is by TIME WINDOW (days have parent_coord=null); day→session→atom is by parent_coord.
    const kidRows: any[] = depth >= max ? []
      : row.grain === "week"
        ? db.query("SELECT coord FROM legos WHERE grain='day' AND start_ts >= ? AND start_ts < ? ORDER BY start_ts").all(row.start_ts, row.end_ts)
        : db.query("SELECT coord FROM legos WHERE parent_coord = ? ORDER BY start_ts").all(legoCoord);
    const children = kidRows.map((k) => walk(k.coord, depth + 1)).filter(Boolean);
    const counts: Record<string, number> = {};
    if (row.grain === "atom") {
      try { const s = JSON.parse(row.stats || "{}").source; if (s) counts[s] = 1; } catch { /* no stats */ }
    } else for (const c of children) for (const s in (c._counts || {})) counts[s] = (counts[s] || 0) + c._counts[s];
    const src = Object.keys(counts).sort((a, b) => counts[b]! - counts[a]!)[0] || null;
    const n = children.length ? children.reduce((a: number, c: any) => a + c.n, 0) : (kidRows.length || 1);
    const slen = (row.summary || row.content || "").length;
    const dc = (row.grain === "week" || row.grain === "day") ? legoCoordToDate(legoCoord) : null;
    return { coord: dc || legoCoord, lc: legoCoord, grain: row.grain, state: row.state, n, childCount: kidRows.length, slen, ts: row.start_ts, end_ts: row.end_ts, src, _counts: counts, children };
  };
  const t = walk(wk.node.coord, 0);
  if (t) t.coord = weekCoord;   // root keyed by the date-coord the client asked for
  return t;
}

/** Returns a Response for any /api/<webui> path, or null if not a webui path (fall through to the generic router). */
export function handleWebuiApi(db: Database, url: URL): Response | null {
  const p = url.pathname;
  const qp = (k: string) => url.searchParams.get(k);

  if (p === "/api/root") {
    // latest week → date-coord the frontend can lookup(); fall back to most-recent any-grain
    try {
      const w: any = db.query("SELECT coord FROM legos WHERE grain='week' ORDER BY start_ts DESC LIMIT 1").get();
      const coord = w ? (legoCoordToDate(w.coord) ?? w.coord) : null;
      return J({ ok: true, coord });
    } catch (e) { return J({ ok: false, coord: null, err: String((e as Error)?.message ?? e) }); }
  }

  if (p === "/api/roots") {
    // the last N weeks as date-coords, OLDEST→NEWEST (left→right) — the GUI roots a forest of week-trees
    try {
      const n = Math.max(1, Math.min(12, parseInt(qp("weeks") ?? "4", 10) || 4));
      const rows: any[] = db.query("SELECT coord FROM legos WHERE grain='week' ORDER BY start_ts DESC LIMIT ?").all(n);
      const coords = rows.map((r) => legoCoordToDate(r.coord) ?? r.coord).reverse();
      return J({ ok: true, coords });
    } catch (e) { return J({ ok: false, coords: [], err: String((e as Error)?.message ?? e) }); }
  }

  if (p === "/api/skeleton") {
    let tree = null, ok = true, err = "";
    const d = parseInt(qp("max") ?? "9", 10), md = Number.isFinite(d) ? d : 9;
    const all = qp("all") === "1";   // include NOT-done atoms/clusters (ghosts) — used only for the active week
    try { tree = all ? skelAll(db, qp("coord") ?? "", md) : skel(db, qp("coord") ?? "", 0, md); }
    catch (e) { ok = false; err = (e as Error)?.message ?? String(e); }
    return J({ ok, tree, err });
  }

  if (p === "/api/tree") {
    let tree = null, ok = true, err = "";
    const d = parseInt(qp("depth") ?? "1", 10);
    const md = Number.isFinite(d) ? Math.max(0, Math.min(3, d)) : 1;
    try { tree = buildTree(db, qp("coord") ?? "", 0, md); }
    catch (e) { ok = false; err = (e as Error)?.message ?? String(e); }
    return J({ ok, tree, err });
  }

  if (p === "/api/view") {
    let text = "", ok = true;
    try { text = redact(renderTreeView(db, qp("coord") ?? "")); }
    catch (e) { ok = false; text = "render error: " + ((e as Error)?.message ?? String(e)); }
    return J({ ok, text });
  }

  if (p === "/api/briefing") {
    // the EXACT session-start hook text an agent is injected (engram snapshot, text mode = the canonical
    // renderer). JID-redacted, but newlines PRESERVED — do NOT use clean(), it flattens the briefing.
    let text = "", ok = true;
    try { text = redact(handleSnapshot(db, { mode: "text" })._rendered); }
    catch (e) { ok = false; text = "briefing error: " + ((e as Error)?.message ?? String(e)); }
    return J({ ok, text });
  }

  if (p === "/api/progress") {
    // two-counter model: done (monotonic) + remaining = dirty+pending (spiky). NEVER one ratio.
    try {
      const rows: any[] = db.query("SELECT grain, COALESCE(NULLIF(state,''),'empty') st, COUNT(*) c FROM legos GROUP BY grain, st").all();
      const byGrain: Record<string, any> = {};
      let done = 0, dirty = 0, pending = 0, total = 0;
      for (const r of rows) {
        const g = r.grain || "?";
        byGrain[g] = byGrain[g] || { grain: g, done: 0, dirty: 0, pending: 0, other: 0, total: 0 };
        byGrain[g].total += r.c; total += r.c;
        if (r.st === "done") { byGrain[g].done += r.c; done += r.c; }
        else if (r.st === "dirty") { byGrain[g].dirty += r.c; dirty += r.c; }
        else if (r.st === "pending") { byGrain[g].pending += r.c; pending += r.c; }
        else byGrain[g].other += r.c;
      }
      return J({ ok: true, perGrain: Object.values(byGrain), overall: { done, dirty, pending, remaining: dirty + pending, total } });
    } catch (e) { return J({ ok: false, err: String((e as Error)?.message ?? e) }); }
  }

  if (p === "/api/new-nodes") {
    // the tree-grow feed: done legos narrated since the cursor. Client UPSERTS by coord
    // (a lego can flip done→dirty→done) and attaches via parent_coord.
    try {
      const since = parseInt(qp("since") ?? "0", 10) || 0;
      const rows: any[] = db.query(
        "SELECT coord, grain, parent_coord, start_ts, end_ts, summary, updated_ts FROM legos WHERE state='done' AND updated_ts > ? ORDER BY updated_ts ASC LIMIT 1000",
      ).all(since);
      let cursor = since;
      const nodes = rows.map((r) => {
        if (r.updated_ts > cursor) cursor = r.updated_ts;
        return {
          coord: r.coord,                              // lego coord = stable identity (client reveal key)
          dateCoord: legoToDateCoord(db, r.coord),     // current display position → client buckets the reveal by its day
          grain: r.grain, parent_coord: r.parent_coord,
          ts: r.start_ts, end_ts: r.end_ts,
          summary: clean(r.summary), updated_ts: r.updated_ts,
        };
      });
      return J({ ok: true, nodes, cursor });
    } catch (e) { return J({ ok: false, err: String((e as Error)?.message ?? e) }); }
  }

  if (p === "/api/daemon-status") {
    let running = false, pid: number | null = null, uptimeSec: number | null = null;
    try {
      const lockPath = join(homedir(), ".engram", "daemon.lock");
      const txt = readFileSync(lockPath, "utf8").trim();
      const m = txt.match(/\d+/);
      pid = m ? parseInt(m[0], 10) : null;
      if (pid) { try { process.kill(pid, 0); running = true; } catch { running = false; } }
      try { uptimeSec = Math.floor((Date.now() - statSync(lockPath).mtimeMs) / 1000); } catch { /* ignore */ }
    } catch { /* no lock = not running */ }
    let watermarks: { source: string; last_poll_ts: number }[] = [];
    try {
      const wm: any[] = db.query("SELECT key, value FROM system_state WHERE key LIKE 'last_poll_ts:%'").all();
      watermarks = wm.map((r) => ({ source: String(r.key).slice("last_poll_ts:".length), last_poll_ts: parseInt(r.value, 10) || 0 }));
    } catch { /* no system_state */ }
    // "currently narrating" pointer — out-of-band in system_state (see
    // src/orchestrator/narrating-signal.ts). [] until the daemon lands it.
    // Stale entries (ts older than 30s, e.g. a crash that skipped the finally) are dropped here.
    let narrating: { coord: string; grain?: string; ts?: number }[] = [];
    try {
      const nr: any = db.query("SELECT value FROM system_state WHERE key='narrating'").get();
      if (nr && nr.value) {
        const arr = JSON.parse(nr.value);
        const nowS = Math.floor(Date.now() / 1000);
        if (Array.isArray(arr)) narrating = arr.filter((x: any) => x && x.coord && (!x.ts || nowS - x.ts < 30));
      }
    } catch { /* no/invalid narrating key */ }
    return J({ ok: true, running, pid, uptimeSec, watermarks, narrating });
  }

  return null;
}
