// Codex source detector. Returns SourceStatus shape consumed by
// `engram doctor` and `engram connect`. Pure function — no side effects.
//
// Extracted from src/cli/commands/connect/detectors.ts as part of the
// connector-colocation refactor (Phase 1.2).

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../config";
import { getLastPollTs } from "../../db";
import type { SourceStatus } from "../../cli/commands/connect/detectors";

const FRESHNESS_WINDOW_SEC = 600; // 10 min

function toIso(ts: number | null): string | null {
  if (ts === null) return null;
  try {
    return new Date(ts * 1000).toISOString();
  } catch {
    return null;
  }
}

function isFresh(ts: number | null): boolean {
  if (ts === null) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  return nowSec - ts < FRESHNESS_WINDOW_SEC;
}

export function detectCodex(home: string, db: Database, cfg: EngramConfig): SourceStatus {
  const installed = existsSync(join(home, ".codex"));
  const configured = cfg.sources.codex?.connected === true;
  const last_poll_ts = getLastPollTs(db, "codex");
  return {
    installed,
    configured,
    auth: "n/a",
    last_poll_ts,
    last_poll_iso: toIso(last_poll_ts),
    fresh: isFresh(last_poll_ts),
  };
}
