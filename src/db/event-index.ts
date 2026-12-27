// Keeps the full-text index raw_events_fts in step with raw_events.

import type { Database } from "bun:sqlite";

/** The text to index for one event, as SQL. NULL means that the event is not indexed. `row` is a
 *  prefix such as "new.". */
function eventText(row: string): string {
  const field = (name: string) => `json_extract(${row}payload, '$.${name}')`;
  const both = (a: string, b: string) => `COALESCE(${field(a)}, '') || ' ' || COALESCE(${field(b)}, '')`;
  return `CASE
    WHEN ${row}source IN ('claude', 'codex', 'openclaw') AND ${row}type IN ('user_said', 'agent_said') THEN ${field("text")}
    WHEN ${row}source = 'gmail' AND ${row}type LIKE 'email_%' THEN ${both("subject", "snippet")}
    WHEN ${row}source = 'git' AND ${row}type = 'commit_pushed' THEN ${field("message")}
    WHEN ${row}source = 'agent' AND ${row}type LIKE 'note_%' THEN ${field("text")}
    WHEN ${row}source = 'calendar' THEN ${both("title", "location")}
    WHEN ${row}source = 'sms' THEN ${field("body")}
    WHEN ${row}source = 'call' THEN ${field("contact")}
    WHEN ${row}source = 'push' THEN ${both("title", "text")}
    WHEN ${row}source = 'photo' THEN ${field("caption")}
    WHEN ${row}source = 'note' THEN ${both("title", "text")}
    WHEN ${row}source = 'health' THEN ${field("text")}
  END`;
}

const INSERT_TRIGGER = `CREATE TRIGGER raw_events_fts_insert AFTER INSERT ON raw_events
WHEN ${eventText("new.")} IS NOT NULL
BEGIN
  INSERT INTO raw_events_fts (id, source, type, ts, text)
  VALUES (new.id, new.source, new.type, new.ts, ${eventText("new.")});
END`;

/** Installs the insert trigger. When a database has none, or an older one, this also indexes the
 *  stored events that are missing. */
export function ensureEventIndex(db: Database): void {
  const installed = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'raw_events_fts_insert'")
    .get() as { sql: string } | null;
  if (installed?.sql === INSERT_TRIGGER) return;
  db.transaction(() => {
    db.run("DROP TRIGGER IF EXISTS raw_events_fts_insert");
    db.run(INSERT_TRIGGER);
    db.run(`
      INSERT INTO raw_events_fts (id, source, type, ts, text)
      SELECT id, source, type, ts, ${eventText("")} FROM raw_events
      WHERE ${eventText("")} IS NOT NULL AND id NOT IN (SELECT id FROM raw_events_fts)`);
  }).immediate();
}
