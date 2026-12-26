// `engram retry <coord>` — manually reset a failed lego back to dirty.
//
// Used when a lego transitioned to 'failed' (exhausted MAX_RETRIES) and the
// user/agent has reason to believe the next narration will succeed
// (e.g., Ollama was down; model bug fixed; manual intervention).
//
// Behavior:
//   - failed → dirty + retry_count=0  (the only path that succeeds)
//   - non-failed coords: error (use `engram dirty` to see what's actually narratable)
//   - missing coord: error
//
// Exit codes:
//   0 — success (lego reset)
//   1 — coord not found
//   2 — bad input (missing arg, non-failed state)

import type { Database } from "bun:sqlite";

export interface RetryOpts {
  coord: string;
  json?: boolean;
}

export interface RetryResult {
  ok: boolean;
  coord: string;
  prevState?: string;
  newState?: string;
  error?: string;
}

/** Pure function — testable without spawning a subprocess. */
export function retryLego(db: Database, coord: string): RetryResult {
  const row = db.prepare(`SELECT state FROM legos WHERE coord = ?`).get(coord) as { state: string } | undefined;
  if (!row) {
    return { ok: false, coord, error: `coord not found: ${coord}` };
  }
  if (row.state !== "failed") {
    return {
      ok: false, coord, prevState: row.state,
      error: `lego state is '${row.state}', not 'failed' — only failed legos can be retried`,
    };
  }
  db.prepare(`
    UPDATE legos
    SET state='dirty', retry_count=0, updated_ts = strftime('%s','now')
    WHERE coord = ?
  `).run(coord);
  return { ok: true, coord, prevState: "failed", newState: "dirty" };
}

/** CLI entry point. Opens DB, calls retryLego, prints result. */
export async function runRetry(db: Database, opts: RetryOpts): Promise<void> {
  if (!opts.coord || opts.coord.trim() === "") {
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: "missing coord argument" }, null, 2) + "\n");
    } else {
      process.stderr.write(`engram retry: missing coord argument\nUsage: engram retry <coord>\n`);
    }
    process.exit(2);
  }
  const result = retryLego(db, opts.coord);
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else if (result.ok) {
    process.stdout.write(`✓ reset ${result.coord} from 'failed' to 'dirty' (next cascade will re-narrate)\n`);
  } else {
    process.stderr.write(`engram retry: ${result.error}\n`);
  }
  process.exit(result.ok ? 0 : (result.error?.includes("not found") ? 1 : 2));
}
