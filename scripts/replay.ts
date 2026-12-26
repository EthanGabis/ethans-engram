#!/usr/bin/env bun
// CLI entrypoint. The narration loops live in src/replay/service.ts so the
// polling daemon can drive the same pipeline in-process without shelling
// out. This script remains: fixture loading + arg parsing + service call.
//
// CLI: replay.ts [maxAtomNarrations] [maxSessionRollups] [maxDayNarrations] [maxWeekNarrations] [--wipe] [--from-db]

import { readdirSync, readFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { notSupersededSql } from "../src/events/predicates";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeIngestor } from "../src/connectors/claude/normalize";
import { gmailIngestor } from "../src/connectors/gmail/normalize";
import { gitIngestor } from "../src/connectors/git/normalize";
import { fmtLocal } from "../src/clock";
import { splitSessions, INACTIVITY_SEC } from "../src/grouper/session";
import { TICK_SEC } from "../src/grouper/tick";
import { openDb, insertEvent, dbStats, setState, getState } from "../src/db";
import { affectsNarration } from "../src/events/predicates";
import { replay } from "../src/replay/service";
import type { Event } from "../src/types";

const FIXTURE_ROOT = join(import.meta.dir, "..", "tests", "fixtures", "private");
const OUTPUT_DIR = join(import.meta.dir, "..", "tests", "harness", "outputs");
const LOOP_TICK_SEC = 5 * 60;

function loadAllEvents(): Event[] {
  const all: Event[] = [];

  const claudeDir = join(FIXTURE_ROOT, "claude");
  if (existsSync(claudeDir)) {
    for (const f of readdirSync(claudeDir).filter((x) => x.endsWith(".jsonl"))) {
      const path = join(claudeDir, f);
      all.push(...claudeIngestor.normalize(readFileSync(path, "utf-8"), { sourcePath: path }));
    }
  }

  const gmailDir = join(FIXTURE_ROOT, "gmail");
  if (existsSync(gmailDir)) {
    for (const f of readdirSync(gmailDir).filter((x) => x.endsWith(".json"))) {
      const path = join(gmailDir, f);
      const data = JSON.parse(readFileSync(path, "utf-8"));
      // Phase 1 (Opus Critical #1) intentionally chooses the LEGACY-FALLBACK
      // option: by NOT passing ctx.userSentThreads, gmailIngestor.normalize
      // keeps its old "userSent || directlyAddressed" rule for this dev-only
      // entrypoint. Production (runGmailAdapter) pre-computes userSentThreads
      // from the DB and threads it through, switching to the new rule.
      // Why not thread userSentThreads here too? Because replay.ts builds
      // events purely from in-memory JSON without a DB read; deriving the
      // set would require either a second JSON pass or a DB query, neither
      // worth the complexity for a non-load-bearing script. The legacy rule
      // is good enough for replay-driven local testing.
      all.push(...gmailIngestor.normalize(data, { sourcePath: path }));
    }
  }

  const gitDir = join(FIXTURE_ROOT, "git");
  if (existsSync(gitDir)) {
    for (const f of readdirSync(gitDir).filter((x) => x.endsWith(".json"))) {
      const path = join(gitDir, f);
      const data = JSON.parse(readFileSync(path, "utf-8"));
      all.push(...gitIngestor.normalize(data, { sourcePath: path }));
    }
  }

  return all.sort((a, b) => a.ts - b.ts);
}

async function main() {
  if (!existsSync(OUTPUT_DIR)) mkdirSync(OUTPUT_DIR, { recursive: true });

  const maxNarrationsArg = process.argv[2];
  const maxRollupsArg = process.argv[3];
  const maxDayNarrationsArg = process.argv[4];
  const maxWeekNarrationsArg = process.argv[5];
  const maxNarrations =
    maxNarrationsArg && /^\d+$/.test(maxNarrationsArg) ? parseInt(maxNarrationsArg, 10) : 10000;
  const maxRollups =
    maxRollupsArg && /^\d+$/.test(maxRollupsArg) ? parseInt(maxRollupsArg, 10) : 1000;
  // All four budget defaults match scripts/daemon.ts catchup path.
  // End-of-walk pass narrates each day/week exactly once. Defaults sized
  // for typical catchup windows; tick/session budgets keep their headroom
  // for huge corpora.
  const maxDayNarrations =
    maxDayNarrationsArg && /^\d+$/.test(maxDayNarrationsArg)
      ? parseInt(maxDayNarrationsArg, 10)
      : 500;
  const maxWeekNarrations =
    maxWeekNarrationsArg && /^\d+$/.test(maxWeekNarrationsArg)
      ? parseInt(maxWeekNarrationsArg, 10)
      : 100;

  const dbPath = process.env.ENGRAM_DB ?? join(homedir(), ".engram", "engram.db");
  const dbWipe = process.argv.includes("--wipe");
  if (dbWipe && existsSync(dbPath)) {
    console.log(`--wipe flag: removing ${dbPath}`);
    unlinkSync(dbPath);
    for (const ext of ["-wal", "-shm"]) {
      const p = dbPath + ext;
      if (existsSync(p)) unlinkSync(p);
    }
  }
  const db = openDb(dbPath);

  const prevPoll = parseInt(getState(db, "replay_cursor") ?? "0", 10);
  if (prevPoll > 0) console.log(`(incremental: previous replay_cursor=${prevPoll})`);

  // --from-db: run the pipeline over events already in raw_events instead of
  // re-loading fixtures. Used by `engram narrate` for fresh narration passes.
  const fromDb = process.argv.includes("--from-db");
  let allEvents: Event[];
  if (fromDb) {
    const rowsWithSubs = db
      .query(
        `SELECT e.id, e.ts, e.source, e.type, e.payload, e.active,
                json_group_array(json_object('id', s.subject_id, 'kind', s.subject_kind, 'role', s.subject_role)) AS subjects_json
         FROM raw_events e
         LEFT JOIN event_subjects s ON s.event_id = e.id
         WHERE ${notSupersededSql("e")}
         GROUP BY e.id
         ORDER BY e.ts ASC`,
      )
      .all() as any[];
    allEvents = rowsWithSubs.map((r) => ({
      ts: r.ts,
      source: r.source,
      type: r.type,
      payload: JSON.parse(r.payload),
      active: r.active === null ? undefined : r.active === 1,
      subjects: JSON.parse(r.subjects_json).filter((s: any) => s.id !== null),
    }));
    console.log(`--from-db: loaded ${allEvents.length} events from engram.db`);
  } else {
    allEvents = loadAllEvents();
  }
  if (allEvents.length === 0) {
    console.log("no events — run an adapter: `engram adapter claude | engram ingest`, then: engram narrate");
    return;
  }

  const narratableEvents = allEvents.filter(affectsNarration);
  if (narratableEvents.length !== allEvents.length) {
    console.log(
      `filtering ${allEvents.length - narratableEvents.length} silent events from grouper (e.g. agent_read)`,
    );
  }

  const startTs = allEvents[0]!.ts;
  const endTs = allEvents.at(-1)!.ts;
  // Use the last non-agent event ts to avoid alias-seed notes (which may have
  // a far-future ts like 2026) blowing up the simulation loop's `until` bound.
  const dataEvents = allEvents.filter((e) => e.source !== "agent");
  const dataEndTs = dataEvents.length > 0 ? dataEvents.at(-1)!.ts : endTs;
  const totalSessions = splitSessions(narratableEvents).length;

  console.log(
    `loaded ${allEvents.length} message events\n` +
      `${totalSessions} sessions will close\n` +
      `span: ${fmtLocal(startTs)} → ${fmtLocal(endTs)} IST (Asia/Jerusalem)\n` +
      `loop step: ${LOOP_TICK_SEC}s · inactivity: ${INACTIVITY_SEC}s\n` +
      `db: ${dbPath}\n` +
      `narrate up to ${maxNarrations} atoms, ${maxRollups} session rollups\n`,
  );

  const result = await replay(db, {
    // + TICK_SEC slack: with tick-aligned session.end_ts (Phase 1 of
    // tick-aligned-sessions), the session end can be up to TICK_SEC later
    // than the last event's ts. Without this the close-detector never fires
    // and sessions stay live indefinitely. Mirrors the fix at
    // src/replay/service.ts:840.
    until: dataEndTs + INACTIVITY_SEC + TICK_SEC + LOOP_TICK_SEC,
    events: allEvents,
    fromDb,
    maxAtomNarrations: maxNarrations,
    maxSessionRollups: maxRollups,
    maxDayNarrations,
    maxWeekNarrations,
    outputDir: OUTPUT_DIR,
    insertEvent: fromDb ? undefined : (e: Event) => insertEvent(db, e),
  });

  setState(db, "replay_cursor", String(endTs));
  const stats = dbStats(db);
  console.log(
    `\nDB: ${dbPath}\n` +
      `  raw_events: ${stats.raw_events} · event_subjects: ${stats.event_subjects}\n` +
      `  legos: ${stats.legos} (sessions ${stats.sessions}, days ${stats.days}, weeks ${stats.weeks})\n` +
      `  replay_cursor: ${endTs}\n` +
      `  narrations this run: atoms=${result.atoms_narrated} sessions=${result.sessions_narrated} days=${result.days_narrated} weeks=${result.weeks_narrated}\n` +
      `  dirty backlog remaining: ${result.dirty_backlog_remaining}\n` +
      `\nmarkdown outputs in ${OUTPUT_DIR}`,
  );
  db.close();
}

main();
