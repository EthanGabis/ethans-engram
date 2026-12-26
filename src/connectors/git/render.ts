// Git timeline renderer. Turns a git-source event into a single timeline
// row body (used by src/render/timeline.ts's renderRow).
//
// Extracted from src/render/timeline.ts as part of the connector-colocation
// refactor (Phase 1.3). Shared text helpers live in src/render/text-utils.ts.
//
// Phase 2.5 (active/passive shapes): renders ACTIVE prose when the commit
// belongs to the journal-keeper (e.active=true → author email matches one
// of the user's identity emails), else PASSIVE prose with the teammate's
// name as subject. The journal-keeper name comes from resolveJournalKeeper
// so all connectors agree on how to display the user.

import type { Event } from "../../types";
import type { Renderer } from "../../render/timeline";
import { trim, clean, resolveJournalKeeper } from "../../render/text-utils";

export const gitRenderer: Renderer = (e: Event, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const repo = String(p.repo ?? "");
  const msg = trim(clean(String(p.message ?? "")), 200);
  const files = Number(p.files_changed ?? 0);
  const ins = Number(p.insertions ?? 0);
  const del = Number(p.deletions ?? 0);
  const stats = files > 0 ? ` (+${ins} -${del} across ${files} file${files === 1 ? "" : "s"})` : "";

  const authorName = String(p.author_name ?? "").trim();
  const authorEmail = String(p.author_email ?? "");
  const journalKeeper = resolveJournalKeeper(ctx?.user);

  // ACTIVE shape (user's own commit): use journal-keeper as subject
  if (e.active && journalKeeper) {
    return `${journalKeeper} committed to ${repo}: "${msg}"${stats}`;
  }

  // PASSIVE shape (teammate commit OR no identity): use author as subject
  const authorLabel = authorName || (
    authorEmail.indexOf("@") > 0
      ? authorEmail.slice(0, authorEmail.indexOf("@"))
      : authorEmail || "Someone"
  );
  return `${authorLabel} committed to ${repo}: "${msg}"${stats}`;
};
