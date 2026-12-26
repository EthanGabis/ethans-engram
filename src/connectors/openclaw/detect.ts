// OpenClaw source detector. Returns SourceStatus shape consumed by
// `engram doctor` and `engram connect`. Pure function — no side effects.
//
// Extracted from src/cli/commands/connect/detectors.ts as part of the
// connector-colocation refactor (Phase 1.4).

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

// Walks process.env.PATH directly. We don't use Bun.which here because it
// caches the PATH seen at process start, which makes it test-hostile (tests
// that temporarily mutate process.env.PATH will see stale results).
function onPath(bin: string): boolean {
  const path = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of path.split(sep)) {
    if (!dir) continue;
    if (existsSync(join(dir, bin))) return true;
  }
  return false;
}

export function detectOpenclaw(
  home: string,
  db: Database,
  cfg: EngramConfig,
): SourceStatus {
  const dirPresent = existsSync(join(home, ".openclaw"));
  const binOnPath = onPath("openclaw");
  const installed = dirPresent && binOnPath;
  const configured = cfg.sources.openclaw?.connected === true;
  const last_poll_ts = getLastPollTs(db, "openclaw");
  return {
    installed,
    configured,
    auth: "n/a",
    last_poll_ts,
    last_poll_iso: toIso(last_poll_ts),
    fresh: isFresh(last_poll_ts),
  };
}
