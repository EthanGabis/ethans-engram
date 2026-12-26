// Colocated Calendar connector. Everything calendar-specific (adapter,
// normalizer, detector, connect/disconnect, renderer, auth handler) now
// lives under this folder.
//
// Phase 1.6 of the connector-colocation refactor — second auth-bearing
// migration after gmail (Phase 1.5).

import { calendarIngestor } from "./normalize";
import { calendarRenderer } from "./render";
import { detectCalendar } from "./detect";
import { runAuthCalendar, type CalendarAuthOpts } from "./auth";
import { connect, disconnect } from "./connect";
import type { AuthFn, Connector } from "../types";

// AuthFn's opts is `unknown` so the dispatcher can hand-wave per-source
// option shapes through opaquely. Narrow it once at the connector boundary.
const authAdapter: AuthFn = (opts?: unknown) =>
  runAuthCalendar(opts as CalendarAuthOpts | undefined);

// Path to the adapter binary, relative to repo root. The daemon resolves this
// via connectorMap[source].adapterPath (Phase 2.2 removed the legacy stubs).
const ADAPTER_PATH = "src/connectors/calendar/adapter.ts";

export const calendarConnector: Connector = {
  id: "calendar",
  detect: detectCalendar,
  connect,
  disconnect,
  render: calendarRenderer,
  normalize: calendarIngestor,
  adapterPath: ADAPTER_PATH,
  auth: authAdapter,
};
