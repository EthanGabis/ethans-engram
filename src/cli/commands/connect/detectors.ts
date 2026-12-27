// Shared per-source status detectors. One `detect<Source>()` per source
// returns a uniform `SourceStatus` shape. Consumed by `engram doctor` and
// per-source `engram connect` handlers so both commands agree on what
// "installed", "configured", "auth", and "fresh" mean.
//
// All detectors are pure functions — no side effects, no network calls. The
// `last_poll_ts` watermark is read from the DB (system_state table); freshness
// is computed against wall-clock `Date.now()` using the 10-minute poll loop
// budget.

import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../../config";
import type { SourceName } from "../../../connectors/types";
import { connectorMap } from "../../../connectors";
import { detectClaude } from "../../../connectors/claude/detect";
import { detectCodex } from "../../../connectors/codex/detect";
import { detectGit } from "../../../connectors/git/detect";
import { detectGmail } from "../../../connectors/gmail/detect";
import { detectOpenclaw } from "../../../connectors/openclaw/detect";
import { detectCalendar } from "../../../connectors/calendar/detect";

export type { SourceName };
export { detectClaude, detectCodex, detectGit, detectGmail, detectOpenclaw, detectCalendar };

export interface SourceStatus {
  installed: boolean;      // prerequisite present (~/.claude/, openclaw on PATH, etc.)
  configured: boolean;     // source enabled in config
  auth: boolean | "n/a";   // secret present (gmail/calendar only)
  last_poll_ts: number | null;
  last_poll_iso: string | null;
  fresh: boolean;          // last_poll within last 10 min
}

// ---------------------------------------------------------------------------
// Per-source detectors
// ---------------------------------------------------------------------------

// Each detector lives in src/connectors/<source>/detect.ts.

const colocatedDetectors: Record<string, (home: string, db: Database, cfg: EngramConfig) => SourceStatus> =
  Object.fromEntries(Object.entries(connectorMap).map(([id, c]) => [id, c.detect]));

export const detectors: Record<SourceName, (home: string, db: Database, cfg: EngramConfig) => SourceStatus> = {
  ...colocatedDetectors,
} as Record<SourceName, (home: string, db: Database, cfg: EngramConfig) => SourceStatus>;
