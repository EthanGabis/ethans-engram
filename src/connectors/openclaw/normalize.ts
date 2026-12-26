// OpenClaw transcript ingestor.
// Reads ~/.openclaw/agents/*/sessions/*.jsonl and emits events.
// One transcript file = one OpenClaw session (distinct sessionId).
// Each meaningful JSONL line becomes an event. Ingestor is the only place
// subjects get populated — from sessionId, agentId, session metadata, and message role.
//
// Session metadata (sessions.json) provides provider (channel) and room context.
// The adapter joins metadata by sessionId and passes it to normalize() via ctx.sessionMeta.

import { readFileSync } from "node:fs";
import type { Event, IngestContext, Ingestor, Subject } from "../../types";

const SKIP_TYPES = new Set(["compaction", "custom", "branch_summary"]);
const SKIP_ROLES = new Set(["compactionSummary"]);

// OpenClaw metadata for one session, as extracted from sessions.json.
export interface OpenClawSessionMeta {
  provider?: string;   // e.g. "webchat" | "discord"
  chatType?: string;   // "direct" | "group" | "channel" | "room"
  room?: string;       // room/group id when chatType is group/room/channel
}

export interface OpenClawEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
    provider?: string;
    timestamp?: number;
  };
}

export interface ParsedSessionFile {
  sessionId: string | null;
  entries: OpenClawEntry[];
}

/**
 * Parse a session .jsonl file. Returns the sessionId (from the header row if
 * present) and all non-empty entries. Malformed lines are dropped + logged to
 * stderr.
 */
export function parseSessionFile(path: string): ParsedSessionFile {
  const raw = readFileSync(path, "utf-8");
  return parseSessionText(raw, path);
}

export function parseSessionText(raw: string, path?: string): ParsedSessionFile {
  const entries: OpenClawEntry[] = [];
  let sessionId: string | null = null;

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (!rawLine.trim()) continue;
    let line: OpenClawEntry;
    try {
      line = JSON.parse(rawLine);
    } catch {
      process.stderr.write(
        `openclaw: dropped malformed JSONL line${path ? ` in ${path}` : ""}:${i + 1}\n`,
      );
      continue;
    }
    if (line.type === "session") {
      if (typeof (line as any).id === "string") sessionId = (line as any).id;
      continue; // header row — never emitted as an event
    }
    entries.push(line);
  }
  return { sessionId, entries };
}

/**
 * Extract plain text from OpenClaw message content.
 * - String content: pass through.
 * - Array content: concat all {type:"text"} blocks with "\n\n" separator;
 *   skip tool_use, tool_result, thinking, toolCall, and other block types.
 */
export function normalizeContent(entry: OpenClawEntry): string {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n\n");
}

function extractModel(entry: OpenClawEntry): string | null {
  const m = entry.message as Record<string, unknown> | undefined;
  if (!m) return null;
  if (typeof m.model === "string") return m.model;
  return null;
}

/**
 * Build the subjects array for a given entry.
 *
 * Shape:
 *   - thread     · container — always present (the sessionId)
 *   - workspace  · container — agentId, skipped when === "main"
 *   - channel    · source    — provider from sessions.json, skipped if absent
 *   - room       · container — room id, only when chatType is "group" | "room" | "channel"
 *   - agent      · actor     — model name, only for assistant entries
 *   - person     · actor     — userActor (passed in from adapter config)
 */
export function buildSubjects(
  entry: OpenClawEntry,
  sessionMeta: {
    sessionId: string;
    agentId: string;
    meta?: OpenClawSessionMeta;
  },
  userActor: string,
): Subject[] {
  const subjects: Subject[] = [];
  subjects.push({
    id: sessionMeta.sessionId,
    kind: "thread",
    role: "container",
  });
  if (sessionMeta.agentId && sessionMeta.agentId !== "main") {
    subjects.push({
      id: sessionMeta.agentId,
      kind: "workspace",
      role: "container",
    });
  }
  const meta = sessionMeta.meta;
  if (meta?.provider) {
    subjects.push({
      id: meta.provider,
      kind: "channel",
      // SubjectRole is a closed union that doesn't include "source"; the plan
      // asked for role:"source" on channel, but "participant" is the nearest
      // valid role and preserves the signal that the channel participated in
      // the conversation. Flag for Task 2 / team-lead if a role widening is
      // desired.
      role: "participant",
    });
  }
  if (meta?.room && meta.chatType && ["group", "room", "channel"].includes(meta.chatType)) {
    subjects.push({
      id: meta.room,
      kind: "room",
      role: "container",
    });
  }
  const role = entry.message?.role;
  if (role === "assistant") {
    const model = extractModel(entry);
    if (model) {
      subjects.push({ id: model, kind: "agent", role: "actor" });
    }
  }
  subjects.push({ id: userActor, kind: "person", role: "actor" });
  return subjects;
}

/**
 * Parse the timestamp on an entry. OpenClaw uses ISO-8601 on the outer
 * `timestamp` field. Returns unix seconds, or null if unparseable.
 */
function parseEntryTs(entry: OpenClawEntry): number | null {
  if (!entry.timestamp) return null;
  const ms = new Date(entry.timestamp).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

export interface NormalizeOptions {
  sessionId: string;
  agentId: string;
  userActor: string;
  sessionMeta?: OpenClawSessionMeta;
  sourcePath?: string;
}

/**
 * Convert parsed OpenClaw entries into engram events.
 *
 * Emits:
 *   - `user_said`  for message.role === "user"
 *   - `agent_said` for message.role === "assistant"
 *
 * Skips compactionSummary role entries, and compaction/custom/branch_summary
 * types (whole entry). Assistant entries with no text content (pure tool_use,
 * pure thinking) are also skipped.
 */
export function normalize(entries: OpenClawEntry[], opts: NormalizeOptions): Event[] {
  const events: Event[] = [];
  for (const entry of entries) {
    if (!entry.type) continue;
    if (SKIP_TYPES.has(entry.type)) continue;
    if (entry.type !== "message") continue;
    const role = entry.message?.role;
    if (!role) continue;
    if (SKIP_ROLES.has(role)) continue;

    const ts = parseEntryTs(entry);
    if (ts == null) continue;

    const text = normalizeContent(entry);
    if (!text.trim()) continue;

    let type: "user_said" | "agent_said";
    if (role === "user") {
      type = "user_said";
    } else if (role === "assistant") {
      type = "agent_said";
    } else {
      // toolResult, etc. — skip in MVP
      continue;
    }

    const subjects = buildSubjects(
      entry,
      { sessionId: opts.sessionId, agentId: opts.agentId, meta: opts.sessionMeta },
      opts.userActor,
    );

    const payload: Record<string, unknown> = {
      text,
      sessionId: opts.sessionId,
      agentId: opts.agentId,
      uuid: entry.id,
      source_file: opts.sourcePath,
    };
    if (type === "agent_said") {
      const model = extractModel(entry);
      if (model) payload.model = model;
    }

    events.push({
      ts,
      source: "openclaw",
      type,
      active: true,
      payload,
      subjects,
    });
  }
  return events;
}

/**
 * Ingestor wrapper conforming to the standard `Ingestor` contract. The
 * adapter still calls `parseSessionFile` + `normalize` directly because
 * openclaw needs per-session metadata (sessionId, agentId, sessionMeta)
 * that doesn't fit the generic (raw, ctx) shape. This wrapper exists so
 * the colocated `Connector` registry can carry an `ingestor` field for
 * consistency with claude/git.
 *
 * Expects `raw` shaped as `{ sessionId, agentId, entries, sessionMeta? }`.
 */
export const openclawIngestor: Ingestor = {
  id: "openclaw",

  normalize(raw: unknown, ctx?: IngestContext): Event[] {
    if (!raw || typeof raw !== "object") {
      throw new Error(
        "openclaw.normalize expects { sessionId, agentId, entries, sessionMeta? }",
      );
    }
    const r = raw as {
      sessionId?: unknown;
      agentId?: unknown;
      entries?: unknown;
      sessionMeta?: unknown;
    };
    if (typeof r.sessionId !== "string" || typeof r.agentId !== "string") {
      throw new Error(
        "openclaw.normalize: sessionId and agentId must be strings",
      );
    }
    if (!Array.isArray(r.entries)) {
      throw new Error("openclaw.normalize: entries must be an array");
    }
    return normalize(r.entries as OpenClawEntry[], {
      sessionId: r.sessionId,
      agentId: r.agentId,
      userActor: ctx?.userActor ?? "user",
      sessionMeta: r.sessionMeta as OpenClawSessionMeta | undefined,
      sourcePath: ctx?.sourcePath,
    });
  },
};
