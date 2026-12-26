// Colocated Claude connector. Everything claude-specific (adapter, normalizer,
// detector, connect/disconnect, renderer) now lives under this folder.
//
// Phase 1.1 of the connector-colocation refactor.

import { claudeIngestor } from "./normalize";
import { claudeRenderer } from "./render";
import { detectClaude } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter binary, relative to repo root. The daemon resolves this
// via connectorMap[source].adapterPath (Phase 2.2 removed the legacy stubs).
const ADAPTER_PATH = "src/connectors/claude/adapter.ts";

export const claudeConnector: Connector = {
  id: "claude",
  detect: detectClaude,
  connect,
  disconnect,
  render: claudeRenderer,
  normalize: claudeIngestor,
  adapterPath: ADAPTER_PATH,
  // The adapter reports edited-away transcript lines (escape-edit abandoned
  // branches) via _meta:superseded — see ./canonical.ts + ./adapter.ts.
  emitsSuperseded: true,
};
