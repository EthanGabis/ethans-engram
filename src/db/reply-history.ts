import type { Database } from "bun:sqlite";

export function upsertReplyHistory(
  db: Database,
  source: string,
  conversationKey: string,
  ts: number,
): void {
  // INSERT OR REPLACE keeps the latest ts. We don't need to track first_replied —
  // the rule only cares about "did user reply in the last 6 months", which is a
  // MAX query against last_replied_ts.
  db.query(
    `INSERT INTO reply_history (source, conversation_key, last_replied_ts)
     VALUES (?, ?, ?)
     ON CONFLICT(source, conversation_key)
     DO UPDATE SET last_replied_ts = MAX(last_replied_ts, excluded.last_replied_ts)`,
  ).run(source, conversationKey, ts);
}

export function hasRepliedSince(
  db: Database,
  source: string,
  conversationKey: string,
  sinceTs: number,
): boolean {
  const row = db
    .query<{ last_ts: number | null }, [string, string]>(
      `SELECT last_replied_ts AS last_ts
         FROM reply_history
        WHERE source = ? AND conversation_key = ?`,
    )
    .get(source, conversationKey);
  return !!row && (row.last_ts ?? 0) >= sinceTs;
}
