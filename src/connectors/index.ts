// The registry of connectors. Everything that needs "all sources" reads it.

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
