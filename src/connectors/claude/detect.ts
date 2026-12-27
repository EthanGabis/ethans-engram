// Claude source detector. Returns SourceStatus shape consumed by
// `engram doctor` and `engram connect`. Pure function — no side effects.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../config";
import { getLastPollTs } from "../../db";
import type { SourceStatus } from "../../cli/commands/connect/detectors";
import { isFresh, toIso } from "../poll-time";

export function detectClaude(home: string, db: Database, cfg: EngramConfig): SourceStatus {
  const installed = existsSync(join(home, ".claude"));
  const configured = cfg.sources.claude?.connected === true;
  const last_poll_ts = getLastPollTs(db, "claude");
  return {
    installed,
    configured,
    auth: "n/a",
    last_poll_ts,
    last_poll_iso: toIso(last_poll_ts),
    fresh: isFresh(last_poll_ts),
  };
}
