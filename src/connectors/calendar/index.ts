// Calendar connector: adapter, normalizer, detector, connect/disconnect, renderer and auth.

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

// Path to the adapter, relative to the repo root. The daemon runs it.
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
