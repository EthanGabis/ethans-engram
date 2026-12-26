// Note view: open a connecting note and see what it links — the insight, then
// each connected thread rendered as its own small tree (drillable). A note is
// addressed as `<home>.n<k>` (the k-th note homed at that coord).

import type { Database } from "bun:sqlite";
import { lookup, legoToDateCoord } from "./tree-coord";
import { breadcrumb, renderSubtree } from "./tree-view";
import { notesAt, type NoteRow } from "../db/notes";
import { redact } from "./redact";

/** Resolve a note coord `<home-date-coord>.n<k>` → the NoteRow, or null. */
export function resolveNoteCoord(db: Database, coord: string): NoteRow | null {
  const m = coord.match(/^(.+)\.n(\d+)$/);
  if (!m) return null;
  const home = lookup(db, m[1]!);
  if (!home) return null;
  const notes = notesAt(db, home.node.coord);
  return notes[Number(m[2]) - 1] ?? null;
}

/** True if a string looks like a note coord (`….nK`). */
export const isNoteCoord = (s: string): boolean => /\.n\d+$/.test(s);

export function renderNoteView(db: Database, note: NoteRow): string {
  const homeDate = legoToDateCoord(db, note.lca_coord) ?? note.lca_coord;
  const out: string[] = [];
  out.push(`you are here:  ${breadcrumb(homeDate)}  ›  [📝 note]`, "");
  out.push(`📝  ${note.author ?? "agent"} — homed at ${homeDate}`);
  out.push(`    "${note.text.replace(/\s+/g, " ").trim()}"`, "");

  const edges = note.edges.length;
  out.push(`connects ${edges} thread${edges === 1 ? "" : "s"} (◄ = the linked item; drill any):`, "");
  note.edges.forEach((e, i) => {
    const ed = legoToDateCoord(db, e);
    if (!ed) return;
    const lines = renderSubtree(db, ed);
    if (lines.length) lines[0] = `${lines[0]}   ◄ linked (${i + 1}/${edges})`;
    out.push(...lines, "");
  });
  return redact(out.join("\n").trimEnd());
}
