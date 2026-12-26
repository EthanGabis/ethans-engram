// Colocated OpenClaw connector. Everything openclaw-specific (adapter,
// normalizer, detector, connect/disconnect, renderer) now lives under this
// folder.
//
// Phase 1.4 of the connector-colocation refactor.

import { openclawIngestor } from "./normalize";
import { openclawRenderer } from "./render";
import { detectOpenclaw } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter binary, relative to repo root. The daemon resolves this
// via connectorMap[source].adapterPath (Phase 2.2 removed the legacy stubs).
const ADAPTER_PATH = "src/connectors/openclaw/adapter.ts";

export const openclawConnector: Connector = {
  id: "openclaw",
  detect: detectOpenclaw,
  connect,
  disconnect,
  render: openclawRenderer,
  normalize: openclawIngestor,
  adapterPath: ADAPTER_PATH,
};
