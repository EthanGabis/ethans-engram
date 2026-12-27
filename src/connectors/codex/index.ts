// Codex connector: detector, connect/disconnect and renderer.
//
// It has no `adapter`, `adapterPath` or `normalize`: Codex sessions are not imported. The plugin
// only gives Codex access to the memory.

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
};
