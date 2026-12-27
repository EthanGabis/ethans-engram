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
 * Called by `engram auth <source>` to set up or verify credentials. Returns
 * `{ ok, path?, error? }`. Each source defines its own opts; the dispatcher passes them through.
 */
export type AuthFn = (opts?: unknown) => Promise<{
  ok: boolean;
  path?: string;
  error?: string;
}>;

/**
 * What a source must provide.
 *
 * `render` is required, so a source without a renderer does not compile.
 *
 * Optional:
 *   - `disconnect`: not every source can be removed cleanly
 *   - `normalize`: Codex has none, because its events are not imported
 *   - `adapterPath`: the adapter file that the daemon runs with bun (relative to the repo root
 *     or absolute)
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
   *  src/orchestrator/supersede.ts). Claude = true. Opt-in:
   *  a superseded signal mutates derived state. */
  emitsSuperseded?: boolean;
}
