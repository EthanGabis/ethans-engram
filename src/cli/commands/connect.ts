// engram connect <source>
//
// Unified dispatch for per-source onboarding. Each connector follows a locked
// order: detect → install hook (if applicable) → patch config → verify. On any
// mid-flow failure we cascade a rollback so the filesystem + config end up in
// the pre-connect state. No half-finished connections.
//
// The first successful connect on a fresh machine writes ~/.engram/.onboarded
// so downstream commands can tell whether the user has ever onboarded.
//
// Per-source logic lives in ./connect/<source>.ts. Shared types + verify
// helpers live in ./connect/types.ts. This file is the router.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import type { EngramConfig } from "../../config";
import { nowSeconds } from "../../clock";
import type { SourceName } from "./connect/detectors";
import type { Connector, ConnectResult, VerifySpawnFn } from "./connect/types";
import { connectorMap as colocatedConnectorMap } from "../../connectors";

export type { Connector, ConnectOpts, DisconnectOpts, ConnectResult, VerifySpawnFn } from "./connect/types";

// ---------------------------------------------------------------------------
// Registry — the one place that maps SourceName → connector module
// ---------------------------------------------------------------------------

// Project the colocated Connector shape (with id + render + adapterPath) down
// to the legacy { detect, connect, disconnect } shape used by this dispatcher.
// As of Phase 1.7 all connectors are colocated — no `baseConnectors` shim
// remains.
const colocatedConnectors: Record<string, Connector> = Object.fromEntries(
  Object.entries(colocatedConnectorMap).map(([id, c]) => [
    id,
    { detect: c.detect, connect: c.connect, disconnect: c.disconnect } as Connector,
  ]),
);

export const connectors: Record<SourceName, Connector> = {
  ...colocatedConnectors,
} as Record<SourceName, Connector>;

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface RunConnectOpts {
  source: SourceName;
  home: string;
  db: Database;
  cfg: EngramConfig;
  flags?: Record<string, unknown>;
  spawn?: VerifySpawnFn;
}

export async function runConnect(opts: RunConnectOpts): Promise<ConnectResult> {
  const { source, home, db, cfg, flags, spawn } = opts;
  const connector = connectors[source];
  if (!connector) {
    return {
      ok: false,
      source,
      actions: [],
      message: `unknown source: ${source}`,
      error: `no connector registered for ${source}`,
    };
  }

  const result = await connector.connect({ home, db, cfg, flags, spawn });

  if (result.ok) {
    writeSentinelIfFirst(home);
  }

  return result;
}

export async function runDisconnect(opts: RunConnectOpts): Promise<ConnectResult> {
  const { source, home, db, cfg, flags } = opts;
  const connector = connectors[source];
  if (!connector) {
    return {
      ok: false,
      source,
      actions: [],
      message: `unknown source: ${source}`,
      error: `no connector registered for ${source}`,
    };
  }
  if (!connector.disconnect) {
    return {
      ok: false,
      source,
      actions: [],
      message: `disconnect not implemented for ${source}`,
      error: "no disconnect handler",
    };
  }
  return connector.disconnect({ home, db, cfg, flags });
}

// ---------------------------------------------------------------------------
// First-run sentinel
// ---------------------------------------------------------------------------

function writeSentinelIfFirst(home: string): void {
  const sentinel = join(home, ".engram", ".onboarded");
  if (existsSync(sentinel)) return;
  try {
    writeFileSync(sentinel, JSON.stringify({ first_connected_at: nowSeconds() }));
  } catch {
    // Non-fatal: the connect itself succeeded; an unwritable sentinel just
    // means the next connect will try again.
  }
}
