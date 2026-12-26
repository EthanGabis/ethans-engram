// Codex timeline renderer. Turns a codex-source event into a single
// timeline row body (used by src/render/timeline.ts's renderRow).
//
// Extracted from src/render/timeline.ts as part of the connector-colocation
// refactor (Phase 1.2). Shared text helpers live in src/render/text-utils.ts.
//
// Codex's adapter and normalizer haven't shipped yet, but the renderer-
// mandatory contract requires this stub to exist BEFORE the adapter lands —
// a missing renderer would throw at first event instead of silently falling
// back to default key-dumping.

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
