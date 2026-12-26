// Claude timeline renderer. Turns a claude-source event into a single
// timeline row body (used by src/render/timeline.ts's renderRow).
//
// Extracted from src/render/timeline.ts as part of the connector-colocation
// refactor (Phase 1.1). Shared text helpers live in src/render/text-utils.ts
// so this and other per-connector renderers can import them without
// duplicating logic. The import from timeline is type-only and therefore
// safe — no value-level cycle.

import type { Event } from "../../types";
import type { Renderer } from "../../render/timeline";
import { trim, clean, USER_CHARS, AGENT_CHARS, resolveJournalKeeper } from "../../render/text-utils";

export const claudeRenderer: Renderer = (e: Event, ctx) => {
  const p = e.payload as Record<string, unknown>;
  switch (e.type) {
    case "user_said": {
      const journalKeeper = resolveJournalKeeper(ctx?.user) ?? "The user";
      return `${journalKeeper} said: "${trim(clean(String(p.text ?? "")), USER_CHARS)}"`;
    }
    case "agent_said": {
      const model = p.model ? `[${String(p.model).replace("claude-", "")}] ` : "";
      return `${model}"${trim(clean(String(p.text ?? "")), AGENT_CHARS)}"`;
    }
    case "tool_called": {
      const tool = String(p.tool ?? "unknown");
      const input = p.input as Record<string, unknown> | undefined;
      if (!input) return tool;
      if (tool === "Bash") return `Bash(${trim(clean(String(input.command ?? "")), 120)})`;
      if (tool === "Edit" || tool === "Write")
        return `${tool}(${String(input.file_path ?? "")})`;
      if (tool === "Read") return `Read(${String(input.file_path ?? "")})`;
      if (tool === "Grep") return `Grep(${String(input.pattern ?? "")})`;
      if (tool === "Task") {
        const desc = String(input.description ?? "");
        const type = String(input.subagent_type ?? "general");
        return `Task[${type}](${trim(desc, 80)})`;
      }
      const keys = Object.keys(input).slice(0, 3);
      const bits = keys.map((k) => {
        const v = input[k];
        if (typeof v === "string") return `${k}="${trim(clean(v), 40)}"`;
        return `${k}=${typeof v}`;
      });
      return `${tool}(${bits.join(", ")})`;
    }
    default:
      return e.type;
  }
};
