// Calendar source detector. Returns SourceStatus shape consumed by
// `engram doctor` and `engram connect`. Pure function — no side effects.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../config";
import { getLastPollTs } from "../../db";
import type { SourceStatus } from "../../cli/commands/connect/detectors";
import { isFresh, toIso } from "../poll-time";

export function detectCalendar(home: string, db: Database, cfg: EngramConfig): SourceStatus {
  const credsPath = process.env.ENGRAM_CALENDAR_CREDS ?? join(home, ".engram", "calendar.creds.json");
  const auth = existsSync(credsPath);
  const configured = cfg.sources.calendar?.connected === true && auth;
  const last_poll_ts = getLastPollTs(db, "calendar");
  return {
    installed: true,
    configured,
    auth,
    last_poll_ts,
    last_poll_iso: toIso(last_poll_ts),
    fresh: isFresh(last_poll_ts),
  };
}
