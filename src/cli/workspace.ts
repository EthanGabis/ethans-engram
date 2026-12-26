// ERP workspace shell — every user-facing read/write command pipes through
// this helper so the agent sees a consistent screen: module name, session
// identity, breadcrumb, content block, available actions, and alerts.
//
// TTY mode draws a boxed view with `══` (outer) and `──` (inner) separators.
// Piped mode emits a structured JSON envelope with the same fields, ready
// to jq against.
//
// Admin commands (stats/narrate/adapter/config/init/ingest/help) bypass this
// shell and print plain output directly.

export interface WorkspaceAction {
  name: string; // display name, e.g. "today"
  hint?: string; // one-line description, e.g. "jump to today"
  cmd: string; // literal command string, e.g. "engram today"
}

export interface WorkspaceAlert {
  severity: "info" | "warn";
  text: string;
}

export interface WorkspaceReciprocity {
  reads: number;
  deposits: number;
}

export interface WorkspaceArgs {
  module: string; // "HOME" | "MEMORY" | "DIRECTORY" | "SEARCH" | "COMPOSE" | "PROTOCOL"
  session_id: string; // derived once per render via deriveSessionId()
  breadcrumb: string[]; // most recent reads in this session window
  content_str: string; // TTY-rendered content body (may include newlines)
  content_data: unknown; // JSON-mode content body (any shape)
  actions: WorkspaceAction[]; // commands the agent can reach from here
  alerts: WorkspaceAlert[]; // dirty legos, reads-without-writes, etc.
  reciprocity?: WorkspaceReciprocity; // session read/deposit counter + question block
}

const isTTY = Boolean(process.stdout.isTTY);
const c = {
  reset: isTTY ? "\x1b[0m" : "",
  dim: isTTY ? "\x1b[2m" : "",
  bold: isTTY ? "\x1b[1m" : "",
  cyan: isTTY ? "\x1b[36m" : "",
  yellow: isTTY ? "\x1b[33m" : "",
  red: isTTY ? "\x1b[31m" : "",
  green: isTTY ? "\x1b[32m" : "",
};

const OUTER = "═".repeat(78);
const INNER = "─".repeat(78);

function renderHeader(module: string, sessionId: string): string {
  return `${c.bold}ENGRAM${c.reset} ${c.dim}·${c.reset} Session ${c.cyan}${sessionId}${c.reset} ${c.dim}·${c.reset} Module: ${c.bold}${module}${c.reset}`;
}

function renderBreadcrumb(trail: string[]): string {
  if (trail.length === 0) return `${c.dim}breadcrumb: (new session)${c.reset}`;
  return `${c.dim}breadcrumb: ${trail.join(" › ")}${c.reset}`;
}

function renderActions(actions: WorkspaceAction[]): string {
  if (actions.length === 0) return `${c.dim}(no actions)${c.reset}`;
  const lines: string[] = [`${c.bold}actions${c.reset}`];
  for (const a of actions) {
    const hint = a.hint ? ` ${c.dim}— ${a.hint}${c.reset}` : "";
    lines.push(`  ${c.cyan}${a.name}${c.reset}${hint}  ${c.dim}${a.cmd}${c.reset}`);
  }
  return lines.join("\n");
}

function renderAlerts(alerts: WorkspaceAlert[]): string {
  if (alerts.length === 0) return `${c.dim}alerts: none${c.reset}`;
  const lines: string[] = [`${c.bold}alerts${c.reset}`];
  for (const a of alerts) {
    const prefix = a.severity === "warn" ? `${c.yellow}!${c.reset}` : `${c.dim}i${c.reset}`;
    lines.push(`  ${prefix} ${a.text}`);
  }
  return lines.join("\n");
}

function renderReciprocity(r: WorkspaceReciprocity): string {
  const lines: string[] = [];
  lines.push(`${c.dim}reads:${r.reads} deposits:${r.deposits}${c.reset}`);

  if (r.reads > 0 && r.deposits === 0) {
    lines.push("");
    lines.push(`${c.bold}What did you learn?${c.reset} Record it:`);
    lines.push(`  engram decision|observation|report "text"`);
    lines.push("");
    lines.push(`Same entity across sources? Link it:`);
    lines.push(`  engram alias "x = y → Name"`);
    lines.push("");
    lines.push(`Something in memory was wrong? Fix it:`);
    lines.push(`  engram correction "text"`);
  } else if (r.reads > 0 && r.deposits > 0) {
    lines.push(`${c.dim}contributing ✓${c.reset}`);
  }

  return lines.join("\n");
}

export function renderWorkspace(args: WorkspaceArgs): { tty: string; json: object } {
  // --- TTY: boxed layout ---
  const parts: string[] = [];
  parts.push(OUTER);
  parts.push(renderHeader(args.module, args.session_id));
  parts.push(renderBreadcrumb(args.breadcrumb));
  parts.push(INNER);
  parts.push(args.content_str.trimEnd());
  parts.push(INNER);
  parts.push(renderActions(args.actions));
  parts.push(INNER);
  parts.push(renderAlerts(args.alerts));
  if (args.reciprocity) {
    parts.push(INNER);
    parts.push(renderReciprocity(args.reciprocity));
  }
  parts.push(OUTER);
  const tty = parts.join("\n");

  // --- JSON: payload for EVENT (agent contract) ---
  // Event drilldowns emit the full payload so the agent can get an email body,
  // commit message, etc. in ONE call — no need for a follow-up `engram raw
  // --since X --until X+1` to read the body. Without this, retrieval-shaped
  // questions ("what did X say in Y email?") cost 2-3× more than they should
  // because the agent has to triangulate the event's timestamp window after
  // a search hit just to read the body. Token cost of including payload is
  // small (~500 chars per event, capped at PAYLOAD_TRIM_CHARS in event-view.ts).
  if (args.module === "EVENT") {
    const c = args.content_data as import("./event-view").EventDrilldownView;
    const p = c.payload as Record<string, unknown> | null | undefined;
    const text =
      (typeof p?.text === "string" ? p.text : undefined) ??
      (typeof p?.message === "string" ? p.message : undefined) ??
      (typeof p?.subject === "string" ? p.subject : undefined) ??
      "";
    return {
      tty,
      json: {
        ok: true,
        event: {
          id: c.id,
          kind: `${c.source}:${c.type}`,
          text,
          ts: c.ts,
          when: c.when,
          container_coord: c.container?.coord ?? null,
          payload: c.payload,
        },
      },
    };
  }

  // --- JSON: compact payload for COMPOSE (agent contract) ---
  // Deposit writes return id/kind/text + refs_captured count + optional
  // refs_from coord. We intentionally omit the raw refs array — 50 UUIDs
  // is ~2K tokens of noise that agents never act on. The count + source
  // coord are sufficient to refetch if needed.
  if (args.module === "COMPOSE") {
    const c = args.content_data as {
      id: string;
      kind: string;
      text: string;
      refs_captured: number;
      refs_from?: string;
      warnings?: string[];
    };
    const compact: Record<string, unknown> = {
      ok: true,
      id: c.id,
      kind: c.kind,
      text: c.text,
      refs_captured: c.refs_captured,
    };
    if (c.refs_from) compact.refs_from = c.refs_from;
    if (c.warnings) compact.warnings = c.warnings;
    return { tty, json: compact };
  }

  // --- JSON: structured envelope (all other modules) ---
  const json = {
    ok: true,
    screen: {
      module: args.module,
      session_id: args.session_id,
      breadcrumb: args.breadcrumb,
      actions: args.actions,
      alerts: args.alerts,
      reciprocity: args.reciprocity,
    },
    data: args.content_data,
  };

  return { tty, json };
}
