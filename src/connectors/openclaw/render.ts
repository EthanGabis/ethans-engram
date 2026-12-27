// OpenClaw timeline renderer. Turns an openclaw event into a single
// timeline row body (used by src/render/timeline.ts's renderRow).
//
// Conversation events (user_said / agent_said) from ~/.openclaw/agents/*.
// Speaker direction is in the type (user or agent), and the body is the quoted text. A model
// name, when present, is a bracket prefix. Session ids and uuids stay out of the row, because
// the model would copy them into its prose.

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
