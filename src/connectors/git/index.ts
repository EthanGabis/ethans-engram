// Colocated Git connector. Everything git-specific (adapter, normalizer,
// detector, connect/disconnect, renderer, discovery helper) now lives under
// this folder.
//
// Phase 1.3 of the connector-colocation refactor.
//
// Also smoke-tests the "helper as sibling" pattern: discovery.ts is a peer
// of connect.ts (only imported by it), rather than living in a shared dir.

import { gitIngestor } from "./normalize";
import { gitRenderer } from "./render";
import { detectGit } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter binary, relative to repo root. The daemon resolves this
// via connectorMap[source].adapterPath (Phase 2.2 removed the legacy stubs).
const ADAPTER_PATH = "src/connectors/git/adapter.ts";

export const gitConnector: Connector = {
  id: "git",
  detect: detectGit,
  connect,
  disconnect,
  render: gitRenderer,
  normalize: gitIngestor,
  adapterPath: ADAPTER_PATH,
};
