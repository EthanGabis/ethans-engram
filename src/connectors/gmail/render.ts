// Gmail timeline renderer. One timeline row per email_received / email_sent
// event. Dual-shape prose:
//
//   ACTIVE  (e.active === true)  → journal-keeper is the grammatical subject
//                                  ("Vince sent an email to alice: '...'")
//   PASSIVE (e.active !== true) → venue-as-subject prose, no actor foregrounded
//                                  ("An email arrived from bob: '...'")
//
// The two shapes let the model treat mail to the user differently from archived, cc or
// third-party mail. The normalizer decides `active`; this file only reads it.
//
// Events without the flag derive it from `(userIsSender || userIsRecipient)`.
//
// No arrows (→/←/↺): the narrator reads grammatical roles, not symbols.

import type { Event } from "../../types";
import type { Renderer, RenderContext } from "../../render/timeline";
import { trim, clean, resolveJournalKeeper } from "../../render/text-utils";

function userEmails(ctx?: RenderContext): Set<string> | null {
  if (!ctx?.user) return null;
  const s = new Set<string>([ctx.user.primary.email.toLowerCase()]);
  for (const a of ctx.user.aliases) {
    if (a.kind === "email") s.add(a.value.toLowerCase());
  }
  return s;
}

export const gmailRenderer: Renderer = (e: Event, ctx) => {
  const p = e.payload as Record<string, unknown>;
  const subject = trim(clean(String(p.subject ?? "")), 80);
  const snippet = trim(clean(String(p.snippet ?? "")), 160);
  const sender = String(p.sender ?? "").toLowerCase();
  const toList = (Array.isArray(p.to) ? p.to as string[] : []).map(s => String(s).toLowerCase());
  const cc = (Array.isArray(p.cc) ? p.cc as string[] : []).map(s => String(s).toLowerCase());

  const emails = userEmails(ctx);
  const name = resolveJournalKeeper(ctx?.user);
  const userIsSender = emails ? emails.has(sender) : false;
  const userIsRecipient = emails ? toList.some(r => emails.has(r)) : false;
  const userIsCC = emails ? cc.some(r => emails.has(r)) : false;
  const snippetSuffix = snippet ? ` (snippet: "${snippet}")` : "";

  // No identity available — third-person prose fallback. userEmails(ctx) and
  // resolveJournalKeeper(ctx?.user) are synchronized — both return null iff
  // !ctx?.user. The `|| !name` is defensive in case either function diverges.
  if (!emails || !name) {
    if (e.type === "email_sent") {
      return `An email was sent to [${trim(toList.join(","), 60)}]: "${subject}"${snippetSuffix}`;
    }
    return `An email arrived from ${sender}: "${subject}"${snippetSuffix}`;
  }

  // Use the flag from ingest when it is set. Otherwise derive it with the same rule
  // (`sentByUser || directlyAddressed`).
  const active = e.active ?? (userIsSender || userIsRecipient);

  if (active) {
    // ACTIVE shape — journal-keeper is the grammatical subject.
    if (e.type === "email_sent") {
      const others = toList.filter(r => !emails.has(r));
      // Self-only send: every `to` address is one of the user's own emails
      // (and the user is the sender). Treat as a self-forward.
      if (others.length === 0 && userIsRecipient) {
        return `${name} sent an email to themself: "${subject}"${snippetSuffix}`;
      }
      const to_str = others.length > 0 ? others.join(",") : "(none)";
      return `${name} sent an email to ${to_str}: "${subject}"${snippetSuffix}`;
    }
    // email_received in ACTIVE shape: user is a direct recipient (or a
    // self-forward landed in inbox).
    if (userIsSender && userIsRecipient) {
      return `${name} sent an email to themself: "${subject}"${snippetSuffix}`;
    }
    return `${name} received an email from ${sender}: "${subject}"${snippetSuffix}`;
  }

  // PASSIVE shape — venue/event is the grammatical subject; no actor name foregrounded.
  if (e.type === "email_received") {
    if (userIsCC) {
      return `An email arrived from ${sender} (${name} cc'd): "${subject}"${snippetSuffix}`;
    }
    return `An email from ${sender} arrived: "${subject}"${snippetSuffix}`;
  }
  // email_sent by somebody else (a shared mailbox, archived mail). Ingest marks it active=false.
  const to_str = toList.length > 0 ? toList.join(",") : "(none)";
  return `An email was sent by ${sender} to ${to_str}: "${subject}"${snippetSuffix}`;
};
