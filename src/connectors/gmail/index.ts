// Colocated Gmail connector. Everything gmail-specific (adapter, normalizer,
// detector, connect/disconnect, renderer, auth handler) now lives under this
// folder.
//
// Phase 1.5 of the connector-colocation refactor — first auth-bearing
// migration; introduces the `auth?: AuthFn` field on the Connector interface.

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

// Path to the adapter binary, relative to repo root. The daemon resolves this
// via connectorMap[source].adapterPath (Phase 2.2 removed the legacy stubs).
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
