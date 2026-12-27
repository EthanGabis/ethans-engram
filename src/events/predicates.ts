// Events whose insertion should NOT cascade dirty to containing legos.
// Events whose rendering should be suppressed in narrator-visible timelines.
// Keep the two predicates orthogonal — future event types may need only one.

import { loadConfig, getFilterRules, type FilterRule } from "../config";
import { eventIsHidden } from "./filter-rules";
import { isMachineNoise } from "./claude-noise";

/** Canonical list of note sub-verb types. Single source of truth. */
export const NOTE_TYPES = ["alias","decision","correction","observation","project","relationship","report"] as const;

// User filter_rules cache. Loaded lazily on first event ingest (avoids paying
// the config-read cost when the daemon starts but no events have arrived yet).
// Invalidated by `invalidateFilterRuleCache()` from filter-decide so a user
// who just added a hide rule sees it apply to the next event. Cached for the
// process lifetime — process restart re-reads. We deliberately don't TTL:
// stale cache only matters if config changes externally (rare, and the next
// filter-decide call invalidates anyway).
let cachedFilterRules: FilterRule[] | null = null;

function getFilterRulesCached(): FilterRule[] {
  if (cachedFilterRules !== null) return cachedFilterRules;
  try {
    cachedFilterRules = getFilterRules(loadConfig()) ?? [];
  } catch {
    cachedFilterRules = [];
  }
  return cachedFilterRules!;
}

/** Drop the filter-rules cache. Call after user adds/removes a hide rule
 *  so the next ingest sees the change. Safe to call repeatedly. */
export function invalidateFilterRuleCache(): void {
  cachedFilterRules = null;
}

export function affectsNarration(event: { source: string; type: string; payload?: Record<string, unknown> }): boolean {
  if (event.source === "agent" && event.type === "agent_read") return false;
  // Drop machine-injected Claude turns: hooks, user interrupts, subagent protocol. Detected by
  // content, because the transcript's `isMeta` flag is not stored. See claude-noise.ts.
  if (event.source === "claude" && event.type === "user_said" && event.payload) {
    const text = typeof event.payload.text === "string" ? event.payload.text : "";
    if (text && isMachineNoise(text)) return false;
  }
  // Apply the user's hide rules here too. The placeholders of a hidden sender would otherwise
  // be narrated from nothing, because getRawEvents excludes the events. Payload is optional
  // because some tests omit it; the pipeline always passes full events.
  if (event.payload) {
    const rules = getFilterRulesCached();
    if (rules.length > 0) {
      if (eventIsHidden({ source: event.source, payload: event.payload }, rules)) {
        return false;
      }
    }
  }
  return true;
}

const PASSIVE_SOURCES = new Set(["gmail", "calendar", "push", "health"]);

/**
 * Active: the user did something or was addressed. Passive: something happened around the user.
 * Active events extend sessions and mark the week dirty; passive events mark only the day.
 *
 * `event.active` is set at ingest and wins when it is defined. Rows without it use a rule per
 * source. An unknown source counts as active, so a new source is never dropped silently.
 */
export function isActiveEvent(event: { active?: boolean; source: string }): boolean {
  if (event.active !== undefined) return event.active;
  if (PASSIVE_SOURCES.has(event.source)) return false;
  return true;
}

/** Event types that are infrastructure bookkeeping — never user/agent-facing. */
export const INFRASTRUCTURE_TYPES = new Set([
  "agent_read",
]);

/** True when an event should appear in display queries (shapes, actors, cite, counts). */
export function isDisplayableEvent(event: { type: string }): boolean {
  return !INFRASTRUCTURE_TYPES.has(event.type);
}

/**
 * SQL WHERE-clause fragment for queries that should exclude infrastructure events.
 * Derived from INFRASTRUCTURE_TYPES — single source of truth, no manual sync needed.
 * Usage: `WHERE ... AND ${DISPLAYABLE_EVENT_SQL}`
 */
export const DISPLAYABLE_EVENT_SQL = `type NOT IN (${[...INFRASTRUCTURE_TYPES].map(t => `'${t}'`).join(", ")})`;

/**
 * SQL WHERE-clause fragment excluding tombstoned events — source lines that
 * were EDITED AWAY (escape-edit abandoned branches; raw_events.superseded=1,
 * see src/orchestrator/supersede.ts). Every read that feeds atom formation,
 * narration, display, or search must include it: a superseded event is kept
 * for audit but no longer exists as far as the memory is concerned.
 * Usage: `WHERE ... AND ${NOT_SUPERSEDED_SQL}` (prefix the alias yourself:
 * `AND e.superseded IS NOT 1` style via ${notSupersededSql("e")}).
 */
export const NOT_SUPERSEDED_SQL = `(superseded IS NULL OR superseded = 0)`;
export function notSupersededSql(alias: string): string {
  return `(${alias}.superseded IS NULL OR ${alias}.superseded = 0)`;
}
