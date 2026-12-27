// OpenClaw connector: adapter, normalizer, detector, connect/disconnect and renderer.

import { openclawIngestor } from "./normalize";
import { openclawRenderer } from "./render";
import { detectOpenclaw } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter, relative to the repo root. The daemon runs it.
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
