// Claude transcript ingestor.
// Reads ~/.claude/projects/*/<uuid>.jsonl and emits events.
// One transcript file = one Claude session (distinct sessionId).
// Each meaningful JSONL line becomes an event. Ingestor is the only place
// subjects get populated — from sessionId, cwd, and message role.

import { statSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Event, IngestContext, Ingestor, Subject } from "../../types";
import { isMachineNoise } from "../../events/claude-noise";

const SKIP_TYPES = new Set(["queue-operation"]);

// Claude Code injects system content (skill loaders, slash-command expansions,
// hook reminders, background task notifications) as `type=user` turns in the
// transcript. These aren't what the user typed — they're runtime wrapping.
// Filter them out of user_said events so the narrator never treats them as
// human speech.
const SYSTEM_INJECTION_PREFIXES = [
  "Base directory for this skill:",
  "<system-reminder>",
  "<command-name>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<user-prompt-submit-hook>",
  "<command-message>",
  "<command-args>",
  "<task-notification>",
  "<task-id>",
  "<tool-use-id>",
  "<output-file>",
];

// Anything that's an XML-ish runtime wrapping tag that slipped past the
// explicit list. Conservative regex — only triggers if the message STARTS
// with "<name-name...>" and contains a closing-tag-pair or /tmp/claude paths
// that smell like runtime output.
const SYSTEM_INJECTION_REGEX = /^\s*<(task|tool|output|bash|system|command|local|user-prompt)[-\s]/i;
const TMP_CLAUDE_OUTPUT_REGEX = /\/tmp\/claude-\d+\/-Users-/;

function isSystemInjected(text: string): boolean {
  const trimmed = text.trimStart();
  if (SYSTEM_INJECTION_PREFIXES.some((p) => trimmed.startsWith(p))) return true;
  if (SYSTEM_INJECTION_REGEX.test(trimmed)) return true;
  // a message that's mostly a runtime output-file path is injection
  if (TMP_CLAUDE_OUTPUT_REGEX.test(trimmed)) return true;
  return false;
}

/**
 * Normalize Claude model names to a stable family id for the agent subject.
 * `claude-opus-4-6` → `claude-opus`, `claude-sonnet-4-7` → `claude-sonnet`.
 * Filters out `<synthetic>`, which Claude Code uses for runtime-injected turns.
 */
function normalizeModel(model: string | undefined | null): string | null {
  if (!model) return null;
  if (model === "<synthetic>") return null;
  const m = model.match(/^(claude-[a-z]+)/);
  return m ? m[1]! : model;
}

/**
 * Resolve a cwd path to the enclosing project root.
 *
 * Strategy (dumb-system, no heuristics):
 *   1. Walk up from cwd looking for concrete project markers (.git, package.json, etc).
 *      The basename of the first directory that contains one is the project id.
 *   2. Fallback: regex on /Projects/<X>[/<Y>] for cwds whose filesystem has moved
 *      since the transcript was recorded.
 *
 * Cached per cwd to avoid stat-storming during ingestion.
 */
const PROJECT_MARKERS = [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "deno.json"];
const projectCache = new Map<string, string | null>();

function resolveProjectRoot(cwd: string): string | null {
  if (projectCache.has(cwd)) return projectCache.get(cwd) ?? null;

  // 1. Walk up looking for a marker
  let dir = cwd;
  while (dir && dir !== "/" && dir.length > 1) {
    for (const marker of PROJECT_MARKERS) {
      try {
        if (statSync(`${dir}/${marker}`, { throwIfNoEntry: false })) {
          const id = basename(dir);
          projectCache.set(cwd, id);
          return id;
        }
      } catch {
        // ignore, try next marker
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. Fallback: pull the project segment from /Projects/<maybe-group>/<project>/...
  const match = cwd.match(/\/Projects\/(?:[^/]+\/)?([^/]+?)(?:\/|$)/);
  if (match) {
    const id = match[1]!;
    projectCache.set(cwd, id);
    return id;
  }

  projectCache.set(cwd, null);
  return null;
}

function cwdToProject(cwd: string | undefined): Subject | null {
  if (!cwd) return null;
  const id = resolveProjectRoot(cwd);
  if (!id) return null;
  return { id, kind: "project", role: "container" };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function extractToolUses(
  content: unknown,
): Array<{ name: string; input: unknown; id: string }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ name: string; input: unknown; id: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "tool_use") {
      out.push({
        name: String(b.name ?? "unknown"),
        input: b.input ?? {},
        id: String(b.id ?? ""),
      });
    }
  }
  return out;
}

function baseSubjects(line: any, modelName?: string, userActor?: string): Subject[] {
  const subjects: Subject[] = [];
  if (line.sessionId) {
    subjects.push({
      id: line.sessionId,
      kind: "thread",
      role: "container",
    });
  }
  const project = cwdToProject(line.cwd);
  if (project) subjects.push(project);
  const normalizedModel = normalizeModel(modelName);
  if (normalizedModel) {
    subjects.push({ id: normalizedModel, kind: "agent", role: "actor" });
  }
  // the user is always a person-actor on every line of their own transcript
  subjects.push({ id: userActor ?? "user", kind: "person", role: "actor" });
  return subjects;
}

export const claudeIngestor: Ingestor = {
  id: "claude",

  normalize(raw: unknown, ctx?: IngestContext): Event[] {
    if (typeof raw !== "string") {
      throw new Error("claude.normalize expects raw transcript text");
    }
    const events: Event[] = [];
    const sourceFile = ctx?.sourcePath;
    const userActor = ctx?.userActor;

    for (const rawLine of raw.split("\n")) {
      if (!rawLine.trim()) continue;
      let line: any;
      try {
        line = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (!line.type || SKIP_TYPES.has(line.type)) continue;
      if (!line.timestamp) continue;

      const ts = Math.floor(new Date(line.timestamp).getTime() / 1000);
      if (!Number.isFinite(ts)) continue;

      // Drop hook/system-injected turns generically (Task 1.1, 2026-06-04): the
      // transcript marks them isMeta:true (a typed turn has it undefined). This
      // is the clean general hook drop for FUTURE ingests; the load-bearing drop
      // for EXISTING raw_events is affectsNarration (isMeta isn't persisted).
      if (line.isMeta === true) continue;

      // Canonical-branch gate (escape-edit fix, 2026-06-10): when the caller
      // supplies the transcript's live-branch uuid set (computeCanonicalUuids),
      // skip abandoned-branch lines — messages the user edited away or typed
      // and discarded. Sidechain lines are always in the set (pass-through).
      if (
        ctx?.canonicalUuids &&
        typeof line.uuid === "string" &&
        line.uuid &&
        !ctx.canonicalUuids.has(line.uuid)
      ) continue;

      if (line.type === "user") {
        const text = extractTextFromContent(line.message?.content);
        if (!text.trim()) continue;
        // Skip runtime-wrapping turns that Claude Code emits as fake user messages
        // (skill loaders, slash-command expansions, hook output reminders).
        if (isSystemInjected(text)) continue;
        // Drop machine/protocol noise by CONTENT (hooks, interrupts, subagent
        // protocol + spec briefs) so re-fetches don't re-store them. The same
        // detection gates EXISTING events in affectsNarration. See claude-noise.ts.
        if (isMachineNoise(text)) continue;
        events.push({
          ts,
          source: "claude",
          type: "user_said",
          active: true,
          payload: {
            text,
            sessionId: line.sessionId,
            cwd: line.cwd,
            gitBranch: line.gitBranch,
            uuid: line.uuid,
            source_file: sourceFile,
          },
          subjects: baseSubjects(line, undefined, userActor),
        });
        continue;
      }

      if (line.type === "assistant") {
        const model = line.message?.model ?? undefined;
        const text = extractTextFromContent(line.message?.content);

        // Skip synthetic runtime-injected assistant turns (Claude Code uses
        // `<synthetic>` as the model name for hook-generated or system messages).
        if (model === "<synthetic>") continue;

        // MESSAGES ONLY: skip tool_use, thinking, and attachment events.
        // The narrator compresses the dialog between user and agent, not the
        // agent's actions. Tool calls still live in the raw transcripts for
        // other uses, but they don't feed the narrator.
        if (text.trim()) {
          events.push({
            ts,
            source: "claude",
            type: "agent_said",
            active: true,
            payload: {
              text,
              model,
              sessionId: line.sessionId,
              cwd: line.cwd,
              uuid: line.uuid,
              source_file: sourceFile,
            },
            subjects: baseSubjects(line, model, userActor),
          });
        }
        continue;
      }

      // attachment, tool_result, other types are skipped in MVP
    }

    return events;
  },
};

// Kept for reference; not invoked in MVP.
void extractToolUses;
