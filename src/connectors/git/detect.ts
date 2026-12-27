// Git source detector. Returns SourceStatus shape consumed by
// `engram doctor` and `engram connect`. Pure function — no side effects.

import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../config";
import { getLastPollTs } from "../../db";
import type { SourceStatus } from "../../cli/commands/connect/detectors";
import { isFresh, toIso } from "../poll-time";

export function detectGit(_home: string, db: Database, cfg: EngramConfig): SourceStatus {
  const configured = cfg.sources.git?.connected === true;
  const last_poll_ts = getLastPollTs(db, "git");
  return {
    installed: true,
    configured,
    auth: "n/a",
    last_poll_ts,
    last_poll_iso: toIso(last_poll_ts),
    fresh: isFresh(last_poll_ts),
  };
}
