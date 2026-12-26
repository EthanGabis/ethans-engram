// Canonical SourceName declaration. Sources that emit data into raw_events
// and need a registered renderer + (eventually) normalizer + adapter.
//
// codex is included even though its adapter/normalizer aren't built yet —
// the renderer-mandatory contract enforces that codex must have a renderer
// registered BEFORE its adapter ships, preventing a silent fallback.

import type { Database } from "bun:sqlite";

import type { Renderer } from "../render/timeline";
import type { Ingestor } from "../types";
import type { EngramConfig } from "../config";
import type {
  SourceStatus,
} from "../cli/commands/connect/detectors";
import type {
  ConnectOpts,
  ConnectResult,
  DisconnectOpts,
} from "../cli/commands/connect/types";

export type SourceName =
  | "claude"
  | "codex"
  | "git"
  | "gmail"
  | "calendar"
  | "openclaw";

export const SOURCE_NAMES: readonly SourceName[] = [
  "claude",
  "codex",
  "git",
  "gmail",
  "calendar",
  "openclaw",
] as const;

export type Detector = (home: string, db: Database, cfg: EngramConfig) => SourceStatus;
export type ConnectFn = (opts: ConnectOpts) => Promise<ConnectResult>;
export type DisconnectFn = (opts: DisconnectOpts) => Promise<ConnectResult>;

/**
 * Auth function — called from `engram auth <source>` to interactively set up
 * (or verify) source credentials. Returns `{ ok, path?, error? }`. Each
 * source defines its own opts shape internally; the dispatcher passes opts
 * through opaquely.
 *
 * Introduced in Phase 1.5 (gmail) — first auth-bearing connector. Calendar
 * (Phase 1.6) populates this field too.
 */
export type AuthFn = (opts?: unknown) => Promise<{
  ok: boolean;
  path?: string;
  error?: string;
}>;

/**
 * Colocated Connector contract — replaces the legacy interface at
 * src/cli/commands/connect/types.ts as connectors migrate one-by-one.
 *
 * `render` is mandatory: registering a colocated connector without a renderer
 * is a compile error.
 *
 * Optional fields:
 *   - `disconnect`: not every connector supports clean teardown
 *   - `normalize`: codex doesn't have an ingestor yet, but its renderer must
 *     exist before its adapter ships
 *   - `adapterPath`: path the daemon's spawn loop hands to bun for the
 *     adapter binary (relative to repo root or absolute). Phase 2.2 removes
 *     the stubs at scripts/adapters/<source>.ts and switches the daemon to
 *     read this field instead.
 */
export interface Connector {
  id: SourceName;
  detect: Detector;
  connect: ConnectFn;
  render: Renderer;
  disconnect?: DisconnectFn;
  normalize?: Ingestor;
  adapterPath?: string;
  /** Auth handler — populated by sources backed by a secret (gmail, calendar). */
  auth?: AuthFn;
  /** Adapter may emit `_meta:superseded` NDJSON ({uuids}) reporting source
   *  lines that were EDITED AWAY (fell off the live branch). The daemon then
   *  tombstones already-ingested copies + remakes their atoms (see
   *  src/orchestrator/supersede.ts). Claude = true. Defensive opt-in:
   *  a superseded signal mutates derived state. */
  emitsSuperseded?: boolean;
}
