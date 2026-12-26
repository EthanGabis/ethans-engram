// Central registry of colocated connectors. Each Phase 1.x migration adds
// one entry here; Phase 2 deletes the legacy registries in
// src/cli/commands/connect.ts, src/cli/commands/connect/detectors.ts, and
// src/render/timeline.ts once all connectors live in this folder.

import { claudeConnector } from "./claude";
import { codexConnector } from "./codex";
import { gitConnector } from "./git";
import { gmailConnector } from "./gmail";
import { openclawConnector } from "./openclaw";
import { calendarConnector } from "./calendar";
import type { Connector } from "./types";

export const connectors: Connector[] = [
  claudeConnector,
  codexConnector,
  gitConnector,
  gmailConnector,
  openclawConnector,
  calendarConnector,
];

export const connectorMap: Record<string, Connector> = Object.fromEntries(
  connectors.map((c) => [c.id, c]),
);
