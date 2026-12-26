// Shared connector types + verify helpers. Extracted into its own module so
// per-source connectors can import runtime helpers (`defaultVerifySpawn`,
// `verifyAdapter`) without cycling back through the top-level `connect.ts`
// dispatch module.

import { join } from "node:path";
import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../../config";
import type { SourceName, SourceStatus } from "./detectors";

export interface ConnectOpts {
  home: string;
  db: Database;
  cfg: EngramConfig;
  /** Free-form flags: e.g. { settingsFallback: true, discover: true, roots: "a,b,c" }. */
  flags?: Record<string, unknown>;
  /**
   * Test seam: lets a test stub subprocess spawn for the verify step. Mirrors
   * the `_openclawShell` pattern from install-hook.ts. Production leaves this
   * undefined and the connector spawns `bun scripts/adapters/<src>.ts`.
   */
  spawn?: VerifySpawnFn;
}

export interface DisconnectOpts {
  home: string;
  db: Database;
  cfg: EngramConfig;
  flags?: Record<string, unknown>;
}

export interface ConnectResult {
  ok: boolean;
  source: SourceName;
  /** Ordered list of steps actually performed. Useful for agents + debugging. */
  actions: string[];
  message: string;
  error?: string;
  /**
   * True when detect/hook-install needs the user to act outside engram (e.g.
   * install the Claude Code plugin). The CLI surfaces `message` to stdout.
   */
  requires_user_action?: boolean;
}

export interface Connector {
  detect: (home: string, db: Database, cfg: EngramConfig) => SourceStatus;
  connect: (opts: ConnectOpts) => Promise<ConnectResult>;
  disconnect?: (opts: DisconnectOpts) => Promise<ConnectResult>;
}

/**
 * Spawn contract for verify step. Returns an async stream of stdout lines and
 * the exit-code promise — same shape as the daemon's `SpawnedAdapter`. Tests
 * stub this; production spawns `bun` via `node:child_process`.
 */
export type VerifySpawnFn = (
  source: SourceName,
  sinceTs: number,
  untilTs: number,
) => { lines: AsyncIterable<string>; exited: Promise<number> };

/**
 * Production verify spawn — `bun <connectorMap[source].adapterPath>` with
 * since/until args. Drains stdout (NDJSON; ignored here — we only care about
 * exit code). Matches `runAdapter()` in scripts/daemon.ts (Phase 2.2 routes
 * adapter paths through the connector registry instead of scripts/adapters/<src>.ts).
 */
export function defaultVerifySpawn(): VerifySpawnFn {
  return (source, sinceTs, untilTs) => {
    // Lazy import to avoid circular dep (connectors/index imports connect/types via Connector).
    const { connectorMap } = require("../../../connectors");
    const relPath = connectorMap[source]?.adapterPath;
    if (!relPath) throw new Error(`no adapterPath registered for source: ${source}`);
    // adapterPath is repo-root-relative; types.ts is at src/cli/commands/connect/types.ts
    // so go 4 levels up: connect → commands → cli → src → repo-root.
    const adapterPath = process.env.ENGRAM_DIST
      ? join(process.env.ENGRAM_DIST, `adapter-${source}.js`)
      : join(import.meta.dir, "..", "..", "..", "..", relPath);
    const proc = Bun.spawn(
      ["bun", adapterPath, "--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      // Without `env`, Bun gives the child the environment from before ~/.engram/.env was loaded.
      { env: process.env, stdout: "pipe", stderr: "inherit" },
    );

    async function* iterLines(): AsyncGenerator<string> {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) yield line;
        }
      }
      if (buf.trim()) yield buf;
    }

    return { lines: iterLines(), exited: proc.exited };
  };
}

/**
 * Drain the adapter stream and assert exit 0. Identical exit-code semantics
 * to `runAdapter()` in scripts/daemon.ts.
 */
export async function verifyAdapter(
  spawn: VerifySpawnFn,
  source: SourceName,
  sinceTs: number,
  untilTs: number,
): Promise<{ ok: boolean; exitCode: number; events: number; error?: string }> {
  const run = spawn(source, sinceTs, untilTs);
  let events = 0;
  try {
    for await (const _line of run.lines) {
      events += 1;
    }
    const code = await run.exited;
    if (code === 0) return { ok: true, exitCode: code, events };
    return { ok: false, exitCode: code, events, error: `adapter exit ${code}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, exitCode: -1, events, error: msg };
  }
}
