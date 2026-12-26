// Gmail renderer tests. Dual-shape prose:
//   ACTIVE  (e.active === true OR userIsSender || userIsRecipient): journal-keeper is the subject
//   PASSIVE (otherwise): venue-as-subject prose; no actor foregrounded
// Plus a no-identity fallback when ctx.user is absent.
//
// Covers all 7 paths in src/connectors/gmail/render.ts:
//   1. ACTIVE sent → others
//   2. ACTIVE sent → self-only
//   3. ACTIVE received from sender
//   4. ACTIVE received self-forward (userIsSender && userIsRecipient)
//   5. PASSIVE received cc (userIsCC)
//   6. PASSIVE received third-party
//   7. PASSIVE sent archived
// Plus no-identity sent + no-identity received.

import { describe, it, expect } from "bun:test";
import { gmailRenderer } from "../../../src/connectors/gmail/render";
import type { Event, UserIdentity } from "../../../src/types";

function mkUser(name: string = "Ethan"): UserIdentity {
  return { primary: { email: "ethan@example.com", name }, aliases: [] };
}

function recv(payload: Record<string, unknown>, active?: boolean): Event {
  return { ts: 1_780_000_000, source: "gmail", type: "email_received", payload, subjects: [], active };
}
function sent(payload: Record<string, unknown>, active?: boolean): Event {
  return { ts: 1_780_000_000, source: "gmail", type: "email_sent", payload, subjects: [], active };
}

describe("gmailRenderer — ACTIVE shape", () => {
  it("sent to others → '${name} sent an email to a,b: \"subject\"'", () => {
    const e = sent({
      sender: "ethan@example.com",
      to: ["alice@x.com", "bob@x.com"],
      subject: "lunch",
    }, true);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan sent an email to alice@x.com,bob@x.com: "lunch"`);
  });

  it("sent self-only → '${name} sent an email to themself'", () => {
    const e = sent({
      sender: "ethan@example.com",
      to: ["ethan@example.com"],
      subject: "note to self",
    }, true);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan sent an email to themself: "note to self"`);
  });

  it("received from sender → '${name} received an email from sender'", () => {
    const e = recv({
      sender: "alice@x.com",
      to: ["ethan@example.com"],
      subject: "hi",
    }, true);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan received an email from alice@x.com: "hi"`);
  });

  it("received self-forward (user→user) → '${name} sent an email to themself'", () => {
    // Most email_received rows with userIsSender && userIsRecipient are
    // self-forwards landing in inbox. Prose collapses to "to themself".
    const e = recv({
      sender: "ethan@example.com",
      to: ["ethan@example.com"],
      subject: "reminder",
    }, true);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan sent an email to themself: "reminder"`);
  });
});

describe("gmailRenderer — PASSIVE shape", () => {
  it("received cc → 'An email arrived from sender (${name} cc'd): \"subject\"'", () => {
    const e = recv({
      sender: "alice@x.com",
      to: ["bob@x.com"],
      cc: ["ethan@example.com"],
      subject: "fyi",
    }, false);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`An email arrived from alice@x.com (Ethan cc'd): "fyi"`);
  });

  it("received third-party (no user involvement) → 'An email from sender arrived'", () => {
    const e = recv({
      sender: "alice@x.com",
      to: ["bob@x.com"],
      subject: "spam-ish",
    }, false);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`An email from alice@x.com arrived: "spam-ish"`);
  });

  it("sent archived (not by user) → 'An email was sent by sender to ...'", () => {
    const e = sent({
      sender: "shared@team.com",
      to: ["client@x.com"],
      subject: "shipped",
    }, false);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`An email was sent by shared@team.com to client@x.com: "shipped"`);
  });

  it("appends snippet suffix when payload.snippet is set", () => {
    const e = recv({
      sender: "alice@x.com",
      to: ["bob@x.com"],
      subject: "fyi",
      snippet: "Just checking in on the plan",
    }, false);
    const out = gmailRenderer(e, { user: mkUser() });
    expect(out).toBe(`An email from alice@x.com arrived: "fyi" (snippet: "Just checking in on the plan")`);
  });
});

describe("gmailRenderer — no-identity fallback", () => {
  it("sent without ctx.user → 'An email was sent to [...]: \"subject\"'", () => {
    const e = sent({
      sender: "x@y.com",
      to: ["alice@x.com", "bob@x.com"],
      subject: "hello",
    });
    const out = gmailRenderer(e, {});
    expect(out).toBe(`An email was sent to [alice@x.com,bob@x.com]: "hello"`);
  });

  it("received without ctx.user → 'An email arrived from sender'", () => {
    const e = recv({
      sender: "alice@x.com",
      to: ["bob@x.com"],
      subject: "yo",
    });
    const out = gmailRenderer(e, {});
    expect(out).toBe(`An email arrived from alice@x.com: "yo"`);
  });
});
