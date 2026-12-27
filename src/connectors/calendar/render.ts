// Calendar timeline renderer. event_scheduled rows from the iCal adapter.
//
// Always passive prose: a calendar event is a scheduling record, not something the user did. It
// renders as a sentence (title, optional location, optional attendee count) that the narrator can
// use directly.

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
