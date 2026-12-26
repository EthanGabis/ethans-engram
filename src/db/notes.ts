// Notes — the agent write-back. A note is a CONNECTING node: it has edges to
// many atoms/clusters (stored as stable lego coords) and is HOMED at their
// lowest common ancestor (LCA). Stored in its own table (no legos schema
// change); edges are stable lego coords so they survive reclustering.
//
// Notes are LIGHTWEIGHT cross-links: the write path does NOT trigger a
// re-narration (that costs an LLM pass). They surface on future reads via the
// 📝/notesAt machinery and are FINDABLE through the notes_fts mirror that
// insertNote populates. `markDirtyUp` survives for any caller that explicitly
// WANTS a re-narration, but `engram note` no longer calls it.

import type { Database } from "bun:sqlite";
import { sanitizeFtsQuery } from "./index";

export interface NoteRow {
  id: number;
  ts: number;
  note_type: string;
  text: string;
  lca_coord: string;
  edges: string[];
  author: string | null;
}

export function ensureNotesTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS notes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         INTEGER NOT NULL,
      note_type  TEXT    NOT NULL DEFAULT 'note',
      text       TEXT    NOT NULL,
      lca_coord  TEXT    NOT NULL,
      edges_json TEXT    NOT NULL,
      author     TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS notes_by_lca ON notes(lca_coord)`);
  ensureNotesFts(db);
}

// FTS5 mirror of the notes table so `engram find` can surface notes alongside
// legos + raw events. Like `notes` itself, this is created lazily (NOT in
// schema.sql) — only the WRITE path (ensureNotesTable, via insertNote) ever
// creates it; read paths stay side-effect-free and guard on existence. The
// `content='notes'` external-content table keeps `rowid` aligned with the
// note id, so an FTS hit maps straight back to the note row. We backfill once
// (any unindexed note rows) rather than wire DB triggers, because the notes
// table is hand-written by insertNote and pre-FTS rows may already exist.
function ensureNotesFts(db: Database): void {
  db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      text,
      content='notes',
      content_rowid='id'
    )
  `);
  // One-time backfill: index any note rows not yet mirrored. Cheap — notes are
  // sparse and the NOT IN set is tiny — and idempotent (subsequent opens find
  // every row already present and insert nothing).
  db.run(`
    INSERT INTO notes_fts (rowid, text)
    SELECT id, text FROM notes
    WHERE id NOT IN (SELECT rowid FROM notes_fts)
  `);
}

function notesFtsExists(db: Database): boolean {
  const r = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notes_fts'").get();
  return !!r;
}

/** Ancestry chain of a lego coord: [self, parent, …, root]. */
function ancestry(db: Database, coord: string): string[] {
  const path = [coord];
  let cur = coord;
  let guard = 0;
  while (guard++ < 64) {
    const r = db.prepare("SELECT parent_coord FROM legos WHERE coord = ?").get(cur) as { parent_coord: string | null } | null;
    if (!r || !r.parent_coord) break;
    path.push(r.parent_coord);
    cur = r.parent_coord;
  }
  return path;
}

/** Lowest common ancestor of a set of lego coords (the note's home). */
export function lcaOf(db: Database, coords: string[]): string | null {
  if (coords.length === 0) return null;
  if (coords.length === 1) return coords[0]!;
  const lists = coords.map((c) => ancestry(db, c));
  for (const cand of lists[0]!) {
    if (lists.every((l) => l.includes(cand))) return cand;
  }
  return null;
}

export function insertNote(
  db: Database,
  n: { ts: number; note_type?: string; text: string; lca_coord: string; edges: string[]; author?: string | null },
): number {
  ensureNotesTable(db);
  const res = db
    .prepare("INSERT INTO notes (ts, note_type, text, lca_coord, edges_json, author) VALUES (?, ?, ?, ?, ?, ?)")
    .run(n.ts, n.note_type ?? "note", n.text, n.lca_coord, JSON.stringify(n.edges), n.author ?? null);
  const id = Number(res.lastInsertRowid);
  // Mirror into the FTS index keyed by the same rowid so `engram find` surfaces
  // the note. ensureNotesTable already created notes_fts.
  db.prepare("INSERT INTO notes_fts (rowid, text) VALUES (?, ?)").run(id, n.text);
  return id;
}

export interface NoteSearchHit {
  id: number;
  text: string;
  lca_coord: string;
  edges: string[];
  ts: number;
}

/** Full-text search over note bodies. Side-effect-free: returns [] when the
 *  FTS table doesn't exist yet (no note has ever been written on this DB).
 *  Sanitizes the query the same way searchLegos does so hyphenated / dotted /
 *  multi-word natural queries never crash FTS5. Recency-first (ts DESC). */
export function searchNotes(db: Database, query: string, limit = 20): NoteSearchHit[] {
  if (!notesFtsExists(db)) return [];
  const safe = sanitizeFtsQuery(query);
  if (!safe) return [];
  let rows: any[];
  try {
    rows = db
      .prepare(
        `SELECT notes.id, notes.text, notes.lca_coord, notes.edges_json, notes.ts
           FROM notes_fts
           JOIN notes ON notes.id = notes_fts.rowid
          WHERE notes_fts MATCH ?
          ORDER BY notes.ts DESC
          LIMIT ?`,
      )
      .all(safe, limit) as any[];
  } catch {
    // Malformed FTS expression on this DB — degrade gracefully like renderFind.
    return [];
  }
  return rows.map((r) => {
    let edges: string[] = [];
    try { edges = JSON.parse(r.edges_json); } catch { /* ignore */ }
    return { id: r.id, text: r.text, lca_coord: r.lca_coord, edges, ts: r.ts };
  });
}

/** True if the notes table exists — read paths use this to stay side-effect-free
 *  (they must NOT create the table; only insertNote does). */
function notesTableExists(db: Database): boolean {
  const r = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").get();
  return !!r;
}

function rowToNote(r: any): NoteRow {
  let edges: string[] = [];
  try { edges = JSON.parse(r.edges_json); } catch { /* ignore */ }
  return { id: r.id, ts: r.ts, note_type: r.note_type, text: r.text, lca_coord: r.lca_coord, edges, author: r.author };
}

/** Notes surfaced at this lego coord: homed here (lca_coord) OR linked here (an edge). */
export function notesAt(db: Database, legoCoord: string): NoteRow[] {
  if (!notesTableExists(db)) return [];
  // A connecting note surfaces at EVERY node it links — its home AND each edge.
  // Edges matter independently: two day-grain edges share no parent_coord chain
  // (day↔week link by ts-range), so lcaOf yields "" and matching lca_coord alone
  // would leave the note invisible at both linked days. edges_json holds exact
  // coords as a JSON array, so a quoted LIKE match is exact.
  return (
    db
      .prepare("SELECT * FROM notes WHERE lca_coord = ? OR edges_json LIKE ? ORDER BY ts")
      .all(legoCoord, `%"${legoCoord}"%`) as any[]
  ).map(rowToNote);
}

/** Count of notes homed at this coord OR any of its descendants (for bubbling). */
export function noteCountUnder(db: Database, legoCoord: string): number {
  if (!notesTableExists(db)) return 0;
  // descendants via recursive parent_coord walk down
  const ids = new Set<string>([legoCoord]);
  let frontier = [legoCoord];
  let guard = 0;
  while (frontier.length && guard++ < 256) {
    const next: string[] = [];
    for (const c of frontier) {
      const kids = db.prepare("SELECT coord FROM legos WHERE parent_coord = ?").all(c) as Array<{ coord: string }>;
      for (const k of kids) { if (!ids.has(k.coord)) { ids.add(k.coord); next.push(k.coord); } }
    }
    frontier = next;
  }
  const list = [...ids];
  if (list.length === 0) return 0;
  const ph = list.map(() => "?").join(",");
  const r = db.prepare(`SELECT COUNT(*) n FROM notes WHERE lca_coord IN (${ph})`).get(...list) as { n: number };
  return r.n;
}

/** Mark a lego coord and all its ancestors done→dirty so they re-narrate with
 *  the note woven in. Returns the coords that were flipped. */
export function markDirtyUp(db: Database, legoCoord: string): string[] {
  const marked: string[] = [];
  let cur: string | null = legoCoord;
  let guard = 0;
  while (cur && guard++ < 64) {
    const r = db.prepare("SELECT state, parent_coord FROM legos WHERE coord = ?").get(cur) as
      | { state: string; parent_coord: string | null }
      | null;
    if (!r) break;
    if (r.state === "done") {
      db.prepare("UPDATE legos SET state = 'dirty' WHERE coord = ?").run(cur);
      marked.push(cur);
    }
    cur = r.parent_coord;
  }
  return marked;
}

export function recentNotes(db: Database, limit = 5): NoteRow[] {
  if (!notesTableExists(db)) return [];
  return (db.prepare("SELECT * FROM notes ORDER BY ts DESC LIMIT ?").all(limit) as any[]).map(rowToNote);
}
