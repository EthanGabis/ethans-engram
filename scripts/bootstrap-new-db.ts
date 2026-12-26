#!/usr/bin/env bun
// Bootstrap script — creates a new SQLite DB for the orchestrator rebuild
// and copies forward only what should be preserved (raw_events,
// event_subjects, system_state). Legos are NOT copied; the new orchestrator
// regenerates them from raw_events via `engram catchup --days N --execute`.
//
// Safety contracts:
//   - REFUSES to run if the daemon lockfile exists (~/.engram/daemon.lock)
//   - REFUSES to overwrite an existing new DB
//   - WAL checkpoints the old DB before ATTACH so the read sees committed state
//
// Usage:
//   bun scripts/bootstrap-new-db.ts
//   ENGRAM_OLD_DB=/path/old.db ENGRAM_NEW_DB=/path/new.db bun scripts/bootstrap-new-db.ts

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { applyV6Schema } from "../src/orchestrator/schema";

const OLD_DB = process.env.ENGRAM_OLD_DB ?? `${homedir()}/.engram/engram.db`;
const NEW_DB = process.env.ENGRAM_NEW_DB ?? `${homedir()}/.engram/engram.db.new`;
const DAEMON_LOCK = `${homedir()}/.engram/daemon.lock`;

async function main(): Promise<void> {
  // 1. Daemon lockfile check — refuse if active
  if (existsSync(DAEMON_LOCK)) {
    let pidHint = "";
    try {
      const pidStr = readFileSync(DAEMON_LOCK, "utf8").trim();
      const pid = parseInt(pidStr, 10);
      if (Number.isInteger(pid) && pid > 0) {
        // Probe whether the process is still alive
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
        pidHint = alive
          ? ` (PID ${pid} alive — kill with: kill ${pid})`
          : ` (PID ${pid} dead — remove stale lockfile: rm ${DAEMON_LOCK})`;
      }
    } catch { /* unreadable */ }
    console.error(`ERROR: Daemon lockfile present at ${DAEMON_LOCK}${pidHint}`);
    console.error(`Stop the daemon (or remove the stale lockfile) and re-run.`);
    process.exit(2);
  }

  // 2. Verify old DB exists
  if (!existsSync(OLD_DB)) {
    console.error(`ERROR: Old DB not found at ${OLD_DB}`);
    process.exit(2);
  }

  // 3. Refuse to overwrite an existing new DB
  if (existsSync(NEW_DB)) {
    console.error(`ERROR: New DB already exists at ${NEW_DB}`);
    console.error(`If you really want to start over, delete it first: rm ${NEW_DB}`);
    process.exit(2);
  }

  console.log(`Bootstrapping new DB at ${NEW_DB} from ${OLD_DB}`);

  // 4. WAL checkpoint the old DB so ATTACH sees committed state.
  //    Open read-write briefly just to checkpoint, then close.
  {
    const oldRw = new Database(OLD_DB);
    try {
      oldRw.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);
      console.log(`  ✓ checkpointed old DB WAL`);
    } finally {
      oldRw.close();
    }
  }

  // 5. Open old read-only, new read-write
  const oldDb = new Database(OLD_DB, { readonly: true });
  const newDb = new Database(NEW_DB);

  try {
    // 6. Apply v6 schema to new DB
    applyV6Schema(newDb);
    console.log(`  ✓ applied v6 schema`);

    // 7. Count what we expect to copy
    const eventCount = (oldDb.prepare(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;
    const subjectCount = (oldDb.prepare(`SELECT COUNT(*) AS n FROM event_subjects`).get() as { n: number }).n;
    const stateCount = (oldDb.prepare(`SELECT COUNT(*) AS n FROM system_state`).get() as { n: number }).n;

    console.log(`  copying ${eventCount} raw_events, ${subjectCount} event_subjects, ${stateCount} system_state rows...`);

    // 8. Copy via ATTACH + INSERT-FROM-SELECT, all in one transaction.
    //    AUTOINCREMENT preserves event ids — critical because atom stats
    //    reference event ids and watermarks key off raw_events.id.
    newDb.exec(`ATTACH DATABASE '${OLD_DB.replace(/'/g, "''")}' AS old`);
    newDb.transaction(() => {
      // Explicit column lists guard against column-order divergence between
      // old and new schemas. Matches prod schema verified via PRAGMA table_info.
      newDb.exec(`
        INSERT INTO raw_events (id, ts, source, type, payload, natural_id, references_json, active)
        SELECT id, ts, source, type, payload, natural_id, references_json, active FROM old.raw_events
      `);
      newDb.exec(`
        INSERT INTO event_subjects (event_id, subject_id, subject_kind, subject_role)
        SELECT event_id, subject_id, subject_kind, subject_role FROM old.event_subjects
      `);
      newDb.exec(`
        INSERT INTO system_state (key, value)
        SELECT key, value FROM old.system_state
      `);
    })();
    newDb.exec(`DETACH DATABASE old`);

    // 9. Verify counts match
    const newEventCount = (newDb.prepare(`SELECT COUNT(*) AS n FROM raw_events`).get() as { n: number }).n;
    const newSubjectCount = (newDb.prepare(`SELECT COUNT(*) AS n FROM event_subjects`).get() as { n: number }).n;
    const newStateCount = (newDb.prepare(`SELECT COUNT(*) AS n FROM system_state`).get() as { n: number }).n;

    if (newEventCount !== eventCount) {
      console.error(`ERROR: raw_events count mismatch — old ${eventCount}, new ${newEventCount}`);
      process.exit(1);
    }
    if (newSubjectCount !== subjectCount) {
      console.error(`ERROR: event_subjects count mismatch — old ${subjectCount}, new ${newSubjectCount}`);
      process.exit(1);
    }
    if (newStateCount !== stateCount) {
      console.error(`ERROR: system_state count mismatch — old ${stateCount}, new ${newStateCount}`);
      process.exit(1);
    }
    console.log(`  ✓ copied ${eventCount} raw_events`);
    console.log(`  ✓ copied ${subjectCount} event_subjects`);
    console.log(`  ✓ copied ${stateCount} system_state rows (watermarks preserved)`);
  } finally {
    oldDb.close();
    newDb.close();
  }

  console.log(``);
  console.log(`Next steps:`);
  console.log(`  1. mv ${OLD_DB} ${OLD_DB}.archive  # archive the old DB`);
  console.log(`  2. mv ${NEW_DB} ${OLD_DB}          # promote the new DB`);
  console.log(`  3. engram catchup --days 7 --execute  # populate first week of narrations`);
  console.log(`  4. engram daemon                    # restart with new orchestrator`);
}

main().catch((err) => {
  console.error(`bootstrap failed:`, err);
  process.exit(1);
});
