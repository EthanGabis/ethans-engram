// Claude connector: adapter, normalizer, detector, connect/disconnect and renderer.

import { claudeIngestor } from "./normalize";
import { claudeRenderer } from "./render";
import { detectClaude } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter, relative to the repo root. The daemon runs it.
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
