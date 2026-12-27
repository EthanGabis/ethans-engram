// Git connector: adapter, normalizer, detector, connect/disconnect, renderer and repo discovery.

import { gitIngestor } from "./normalize";
import { gitRenderer } from "./render";
import { detectGit } from "./detect";
import { connect, disconnect } from "./connect";
import type { Connector } from "../types";

// Path to the adapter, relative to the repo root. The daemon runs it.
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
