// Calendar timeline renderer. event_scheduled rows from the iCal adapter.
//
// Always-PASSIVE prose: calendar events are scheduling artifacts, not active
// behavior, so they render as a natural-language sentence the narrator can
// weave directly into the day-pass rollup without parsing the "[cal] ..."
// token shape. Title + optional location + optional attendee count.
//
// Extracted from src/render/timeline.ts as part of the connector-colocation
// refactor (Phase 1.6). Shared text helpers live in src/render/text-utils.ts.
// Phase 2.3 (prose-first rendering) replaced the legacy "[cal] Title @ loc
// w/ N people" token form with the sentence below.

import type { Renderer } from "../../render/timeline";
import { trim, clean } from "../../render/text-utils";

export const calendarRenderer: Renderer = (e, _ctx) => {
  const p = e.payload as Record<string, unknown>;
  const title = trim(clean(String(p.title ?? p.summary ?? "(untitled)")), 80);
  const loc = trim(clean(String(p.location ?? "")), 40);
  const attendees = Array.isArray(p.attendees) ? (p.attendees as unknown[]) : [];

  const parts: string[] = [`A calendar event titled "${title}" was scheduled`];
  if (loc) parts.push(`at ${loc}`);
  if (attendees.length > 0) {
    parts.push(`with ${attendees.length} ${attendees.length === 1 ? "person" : "people"}`);
  }
  return parts.join(" ");
};
