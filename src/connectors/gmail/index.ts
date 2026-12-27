// Gmail connector: adapter, normalizer, detector, connect/disconnect, renderer and auth.

import { gmailIngestor } from "./normalize";
import { gmailRenderer } from "./render";
import { detectGmail } from "./detect";
import { runAuthGmail, type AuthOpts } from "./auth";
import { connect, disconnect } from "./connect";
import type { AuthFn, Connector } from "../types";

// AuthFn's opts is `unknown` so the dispatcher can hand-wave per-source
// option shapes through opaquely. Narrow it once at the connector boundary.
const authAdapter: AuthFn = (opts?: unknown) =>
  runAuthGmail(opts as AuthOpts | undefined);

// Path to the adapter, relative to the repo root. The daemon runs it.
const ADAPTER_PATH = "src/connectors/gmail/adapter.ts";

export const gmailConnector: Connector = {
  id: "gmail",
  detect: detectGmail,
  connect,
  disconnect,
  render: gmailRenderer,
  normalize: gmailIngestor,
  adapterPath: ADAPTER_PATH,
  auth: authAdapter,
};
