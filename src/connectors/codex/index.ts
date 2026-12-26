// Colocated Codex connector. Everything codex-specific (detector,
// connect/disconnect, renderer) now lives under this folder.
//
// Codex's Connector object omits `adapter`, `adapterPath`, and `normalize`:
// codex has no data adapter in v1 — ingestion happens via the plugin hook
// that writes directly into engram. The renderer-mandatory contract from
// Phase 0b ensures codex's renderer must exist before its adapter ships
// (see src/connectors/types.ts).
//
// Phase 1.2 of the connector-colocation refactor.

import { detectCodex } from "./detect";
import { connect, disconnect } from "./connect";
import { codexRenderer } from "./render";
import type { Connector } from "../types";

export const codexConnector: Connector = {
  id: "codex",
  detect: detectCodex,
  connect,
  disconnect,
  render: codexRenderer,
  // No `normalize`, `adapter`, or `adapterPath` — codex's data ingestion
  // isn't built yet (plugin-only in v1).
};
