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
  // Drop machine-injected / protocol claude turns — hooks, user interrupts, and
  // subagent protocol + spec briefs (decided 2026-06-04). These are noise, not
  // the journal-keeper's life. LOAD-BEARING: the re-narration forms atoms from
  // existing raw_events filtered through THIS gate (service.ts:1650), and the
  // transcript `isMeta` flag is not stored on the event, so detection is by
  // content. See src/events/claude-noise.ts.
  if (event.source === "claude" && event.type === "user_said" && event.payload) {
    const text = typeof event.payload.text === "string" ? event.payload.text : "";
    if (text && isMachineNoise(text)) return false;
  }
  // Respect user mute/hide rules at cascade time. Without this gate, a
  // filtered chat's events would create lego placeholders that later narrate
  // to empty content (because getRawEvents excludes them at read time) —
  // producing the "187 empty narrations + 400+ filler" pattern documented
  // in the archive scan (2026-05-25). Payload is optional only to keep the
  // existing test signature working; production callers always pass full events.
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
 * Classifies events as ACTIVE (user did something / was directly addressed)
 * or PASSIVE (something happened in the periphery). Active events extend
 * session boundaries and cascade dirty to week. Passive events don't affect
 * session/week but DO cascade dirty to day+tick.
 *
 * Phase 8 promotes this from a source-level fixed predicate to a per-event
 * tag set at ingest time (event.active). When event.active is defined we
 * trust it. When NULL/undefined (legacy rows pre-migration), we fall back
 * to the source-level rule. Unknown sources default to ACTIVE (fail-safe —
 * new sources are treated as user activity until proven otherwise).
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
