// Git ingestor.
// Takes the sampled commits dump and emits one event per commit.
// Subjects:
//   - author_email → person · actor
//   - repo         → project · container
// No body parsing, no classification — the commit message is already a human
// summary, perfect narrator input.

import type { Event, IngestContext, Ingestor, Subject } from "../../types";

export interface GitNormalizeCtx extends IngestContext {
  userEmails?: string[];
}

interface Commit {
  sha?: string;
  ts?: number;
  author_email?: string;
  author_name?: string;
  message?: string;
  files_changed?: number;
  insertions?: number;
  deletions?: number;
}

interface RepoDump {
  repo?: string;
  commits?: Commit[];
}

interface GitDump {
  repos?: RepoDump[];
}

export const gitIngestor: Omit<Ingestor, "normalize"> & {
  normalize(raw: unknown, ctx?: GitNormalizeCtx): Event[];
} = {
  id: "git",

  normalize(raw: unknown, ctx?: GitNormalizeCtx): Event[] {
    if (!raw || typeof raw !== "object") return [];
    const data = raw as GitDump;
    if (!Array.isArray(data.repos)) return [];
    const events: Event[] = [];
    const sourceFile = ctx?.sourcePath;
    // Active if this commit was authored by one of the journal-keeper's emails.
    // No userEmails ctx → treat every commit as passive (safer default;
    // backward-compatible callers must opt in by threading userEmails through).
    const userEmailSet = ctx?.userEmails
      ? new Set(ctx.userEmails.map((e) => e.toLowerCase()))
      : null;

    for (const repoDump of data.repos) {
      if (!repoDump?.repo || !Array.isArray(repoDump.commits)) continue;
      const repo = repoDump.repo;
      for (const c of repoDump.commits) {
        if (!c.ts || !Number.isFinite(c.ts) || !c.author_email) continue;
        const email = c.author_email.toLowerCase();
        const active = userEmailSet ? userEmailSet.has(email) : false;

        const subjects: Subject[] = [
          { id: email, kind: "person", role: "actor" },
          { id: repo, kind: "project", role: "container" },
        ];

        events.push({
          ts: c.ts,
          source: "git",
          type: "commit_pushed",
          active,
          payload: {
            sha: c.sha,
            repo,
            author_email: email,
            author_name: c.author_name,
            message: c.message ?? "",
            files_changed: c.files_changed ?? 0,
            insertions: c.insertions ?? 0,
            deletions: c.deletions ?? 0,
            source_file: sourceFile,
          },
          subjects,
        });
      }
    }
    return events;
  },
};
