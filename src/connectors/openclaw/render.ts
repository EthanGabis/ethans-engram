// OpenClaw timeline renderer. Turns an openclaw event into a single
// timeline row body (used by src/render/timeline.ts's renderRow).
//
// Conversation events (user_said / agent_said) from ~/.openclaw/agents/*.
// Mirrors claudeRenderer's voice-and-quote pattern — speaker direction is
// in the type (user vs agent), the body is the quoted text. Model name
// (when present, on agent_said) appears as a bracket prefix like
// claudeRenderer. Raw sessionId and uuid stay out of the row body — they
// leak into LLM prose otherwise.
//
// Extracted from src/render/timeline.ts as part of the connector-colocation
// refactor (Phase 1.4). Shared text helpers live in src/render/text-utils.ts.

import type { Event } from "../../types";
import type { Renderer } from "../../render/timeline";
import { trim, clean, USER_CHARS, AGENT_CHARS, resolveJournalKeeper } from "../../render/text-utils";

export const openclawRenderer: Renderer = (e: Event, ctx) => {
  const p = e.payload as Record<string, unknown>;
  switch (e.type) {
    case "user_said": {
      const journalKeeper = resolveJournalKeeper(ctx?.user) ?? "The user";
      return `${journalKeeper} said: "${trim(clean(String(p.text ?? "")), USER_CHARS)}"`;
    }
    case "agent_said": {
      const rawModel = typeof p.model === "string" ? p.model : "";
      // Strip common vendor prefixes for terser display (matches claudeRenderer).
      const model = rawModel
        ? `[${rawModel.replace(/^claude-/, "").replace(/^gpt-/, "")}] `
        : "";
      return `${model}"${trim(clean(String(p.text ?? "")), AGENT_CHARS)}"`;
    }
    default:
      return e.type;
  }
};
