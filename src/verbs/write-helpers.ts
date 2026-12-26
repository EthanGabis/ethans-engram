// Write-side helper extracted from src/cli/index.ts. Both the CLI's note
// dispatch branches and the HTTP server's write tools share this
// path so content-hash idempotency, ref resolution, and dirty-cascade
// reporting are computed in exactly one place.
//
// writeNote takes an explicit sessionId so the caller controls which
// process-scoped id lands on the new event. CLI passes getCliSessionId();
// the HTTP server passes the id it creates at startup.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  insertEvent,
  getEventByNaturalId,
  getEventByShortId,
  getEventIdsForLego,
  getLego,
} from "../db";
import { NOTE_TYPES } from "../events/predicates";
import { nowSeconds } from "../clock";
import { getLastReadContext } from "../cli/workspace-derivers";
import type { Event } from "../types";
import { HandlerError } from "./handlers";

export interface WriteNoteOpts {
  type: string;
  text: string;
  refs?: string[];
  autoRef?: boolean;
  aliasMeta?: {
    scope: "user" | "other";
    primary: string;
    alias_kind: "email" | "name";
    alias_value: string;
    display_name?: string;
  };
}

export interface WriteNoteResult {
  natural_id: string;
  refs: string[];
  dirtied_count: number;
  dirtied_coords: string[];
  refs_source?: string;
  refs_source_coord?: string;
}

/**
 * Insert a note_<type> event with content-hashed natural_id (idempotent
 * write — same content+kind+refs always dedupes).
 *
 * Throws HandlerError on bad type / missing text / unknown refs so callers
 * can route to either fail() (CLI) or a JSON error envelope (HTTP).
 */
export function writeNote(
  db: Database,
  sessionId: string,
  opts: WriteNoteOpts,
): WriteNoteResult {
  if (!(NOTE_TYPES as readonly string[]).includes(opts.type)) {
    throw new HandlerError("BAD_TYPE", `type must be one of: ${NOTE_TYPES.join(",")}`);
  }
  if (!opts.text) throw new HandlerError("MISSING_ARG", "note text required");

  // Resolve short_ids (`e85`) to natural_ids. Canonical storage is
  // natural_id — short_ids are render-only, never persisted.
  const rawRefs = opts.refs ?? [];
  const resolved: string[] = [];
  const missing: string[] = [];
  for (const r of rawRefs) {
    const lego = getLego(db, r);
    if (lego) {
      resolved.push(...getEventIdsForLego(db, lego, 10000));
      continue;
    }
    const byNatural = getEventByNaturalId(db, r);
    if (byNatural) {
      resolved.push(byNatural.natural_id);
      continue;
    }
    const byShort = getEventByShortId(db, r);
    if (byShort) {
      resolved.push(byShort.natural_id);
      continue;
    }
    missing.push(r);
  }
  if (missing.length) throw new HandlerError("BAD_REFS", `unknown refs: ${missing.join(",")}`);

  let refs = Array.from(new Set(resolved));
  let refs_source: string | undefined;
  let refs_source_coord: string | undefined;
  if (refs.length === 0 && opts.autoRef) {
    const ctx = getLastReadContext(db, sessionId);
    refs = ctx.event_ids;
    if (ctx.source_coord && refs.length > 0) {
      refs_source = `${ctx.source_coord} (${refs.length} refs auto-captured from your recent read)`;
      refs_source_coord = ctx.source_coord;
    }
  }

  // Content-hash: identical (kind, trimmed-text, sorted-refs) writes get
  // the same natural_id and dedupe via INSERT OR IGNORE. Trim the text
  // first so CLI/HTTP normalize identically. Sort refs for deterministic
  // hashing — order shouldn't change identity.
  const trimmedText = opts.text.trim();
  const sortedRefs = [...refs].sort().join(",");
  const hashInput = `${opts.type}|${trimmedText}|${sortedRefs}`;
  const noteId = "n_" + createHash("sha1").update(hashInput).digest("hex").slice(0, 12);

  const event: Event = {
    ts: nowSeconds(),
    source: "agent",
    type: `note_${opts.type}`,
    payload: {
      text: trimmedText,
      kind: opts.type,
      note_id: noteId,
      session_id: sessionId,
      ...(opts.type === "alias" && opts.aliasMeta ? {
        scope: opts.aliasMeta.scope,
        primary: opts.aliasMeta.primary,
        alias_kind: opts.aliasMeta.alias_kind,
        alias_value: opts.aliasMeta.alias_value,
        ...(opts.aliasMeta.display_name ? { display_name: opts.aliasMeta.display_name } : {}),
      } : {}),
    },
    subjects: [],
    references: refs.length > 0 ? refs : undefined,
  };
  const result = insertEvent(db, event);

  const out: WriteNoteResult = {
    natural_id: noteId,
    refs,
    dirtied_count: result.dirtied.length,
    dirtied_coords: result.dirtied,
  };
  if (refs_source) out.refs_source = refs_source;
  if (refs_source_coord) out.refs_source_coord = refs_source_coord;
  return out;
}
