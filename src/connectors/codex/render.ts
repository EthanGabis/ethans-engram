// Timeline renderer for Codex events. They are not imported, but the Connector type requires a
// renderer, and without one a Codex event would show as raw JSON.

import type { Event } from "../../types";
import type { Renderer } from "../../render/timeline";
import { trim, clean, USER_CHARS, AGENT_CHARS, resolveJournalKeeper } from "../../render/text-utils";

export const codexRenderer: Renderer = (e: Event, ctx) => {
  const p = e.payload as Record<string, unknown>;
  switch (e.type) {
    case "user_said": {
      const journalKeeper = resolveJournalKeeper(ctx?.user) ?? "The user";
      return `${journalKeeper} said: "${trim(clean(String(p.text ?? "")), USER_CHARS)}"`;
    }
    case "agent_said": {
      const rawModel = typeof p.model === "string" ? p.model : "";
      // Strip common vendor prefixes for terser display (matches openclaw/claude).
      const model = rawModel
        ? `[${rawModel.replace(/^claude-/, "").replace(/^gpt-/, "")}] `
        : "";
      return `${model}"${trim(clean(String(p.text ?? "")), AGENT_CHARS)}"`;
    }
    default:
      return e.type;
  }
};
