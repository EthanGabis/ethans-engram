import { describe, it, expect } from "bun:test";
import { renderTimeline, type RenderContext } from "../../src/render/timeline";
import type { Event, UserIdentity } from "../../src/types";

const PRIMARY = "j.kaminski@enron.com";
const ALIAS = "vkaminski@aol.com";

function makeIdentity(): UserIdentity {
  return {
    primary: { email: PRIMARY, name: "Vince Kaminski" },
    aliases: [
      { kind: "email", value: ALIAS, source: "note", ts: 1000 },
    ],
  };
}

function gmailEvent(opts: {
  ts?: number;
  type: "email_sent" | "email_received";
  sender: string;
  to?: string[];
  cc?: string[];
  subject?: string;
  snippet?: string;
}): Event {
  return {
    ts: opts.ts ?? 1000,
    source: "gmail",
    type: opts.type,
    payload: {
      sender: opts.sender,
      to: opts.to ?? [],
      cc: opts.cc ?? [],
      subject: opts.subject ?? "Test subject",
      ...(opts.snippet ? { snippet: opts.snippet } : {}),
    },
    subjects: [],
  };
}

describe("gmailRenderer recast", () => {
  it("case 1: no ctx → third-person fallback for received", () => {
    const e = gmailEvent({ type: "email_received", sender: PRIMARY, to: ["alice@x.com"] });
    const out = renderTimeline([e], 0);
    expect(out).toContain("An email arrived from j.kaminski@enron.com");
    expect(out).not.toMatch(/← you got/);
    expect(out).not.toMatch(/→ you sent/);
  });

  it("case 1b: no ctx → third-person fallback for sent", () => {
    const e = gmailEvent({ type: "email_sent", sender: PRIMARY, to: ["alice@x.com"] });
    const out = renderTimeline([e], 0);
    expect(out).toContain("An email was sent to [alice@x.com]");
    expect(out).not.toMatch(/→ you sent/);
  });

  it("case 2: ctx + user as sender → name sent", () => {
    const e = gmailEvent({ type: "email_sent", sender: PRIMARY, to: ["alice@x.com"], subject: "Hello" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("Vince Kaminski sent an email to alice@x.com");
    expect(out).toContain('"Hello"');
  });

  it("case 3: ctx + user as recipient → ACTIVE 'name received an email from X'", () => {
    const e = gmailEvent({ type: "email_received", sender: "bob@x.com", to: [PRIMARY], subject: "Meeting" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("Vince Kaminski received an email from bob@x.com");
    expect(out).toContain('"Meeting"');
  });

  it("case 4: self-forward (sender=primary, recipient=alias)", () => {
    const e = gmailEvent({ type: "email_sent", sender: PRIMARY, to: [ALIAS], subject: "FYI" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("Vince Kaminski sent an email to themself");
    expect(out).toContain('"FYI"');
  });

  it("case 5: user cc'd only → PASSIVE 'arrived from X (name cc'd)'", () => {
    const e = gmailEvent({ type: "email_received", sender: "bob@x.com", to: ["alice@x.com"], cc: [PRIMARY], subject: "FYI thread" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("An email arrived from bob@x.com (Vince Kaminski cc'd)");
  });

  it("case 6: third-party email, user not involved", () => {
    const e = gmailEvent({ type: "email_received", sender: "bob@x.com", to: ["alice@x.com"] });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("An email from bob@x.com arrived");
    expect(out).not.toContain("you got");
    expect(out).not.toContain("you cc'd");
    expect(out).not.toContain("Vince");
  });

  it("case 7: user as sender AND in cc → sent path wins", () => {
    const e = gmailEvent({ type: "email_sent", sender: PRIMARY, to: ["alice@x.com"], cc: [ALIAS], subject: "Project update" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("Vince Kaminski sent an email");
    expect(out).not.toContain("(Vince Kaminski cc'd)");
  });

  it("case 8: no `to` field, user as sender → '(none)' path", () => {
    const e = gmailEvent({ type: "email_sent", sender: PRIMARY, to: [], subject: "Draft" });
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([e], 0, ctx);
    expect(out).toContain("Vince Kaminski sent an email to (none)");
    expect(out).toContain('"Draft"');
  });

  it("case 9: mixed-renderer sanity — only gmail rows recast", () => {
    const gmailE = gmailEvent({ type: "email_received", sender: "bob@x.com", to: [PRIMARY], subject: "Check-in" });
    const claudeE: Event = {
      ts: 1100,
      source: "claude",
      type: "user_said",
      payload: { text: "hello world" },
      subjects: [],
    };
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline([gmailE, claudeE], 0, ctx);
    expect(out).toContain("Vince Kaminski received an email from bob@x.com");
    expect(out).toContain('"hello world"');
    // claude row doesn't recast as a gmail row
    expect(out).not.toMatch(/Vince Kaminski received an email from bob@x\.com.*hello world/);
  });

  it("case 10: user name appears in recast rows, no 'you' leak", () => {
    const events = [
      gmailEvent({ type: "email_sent", sender: PRIMARY, to: ["alice@x.com"], subject: "Project" }),
      gmailEvent({ type: "email_received", sender: "bob@x.com", to: [PRIMARY], subject: "Reply" }),
      gmailEvent({ type: "email_received", sender: "bob@x.com", to: ["alice@x.com"], cc: [PRIMARY], subject: "CC note" }),
    ];
    const ctx: RenderContext = { user: makeIdentity() };
    const out = renderTimeline(events, 0, ctx);
    const vincCount = (out.match(/Vince/g) ?? []).length;
    const kaminskiCount = (out.match(/Kaminski/g) ?? []).length;
    expect(vincCount > 0 || kaminskiCount > 0).toBe(true);
    expect(out).not.toMatch(/\byou\b/i);
  });

  it("case 11: uses local-part fallback when identity has no name", () => {
    const identity: UserIdentity = {
      primary: { email: "vkaminski@aol.com" },
      aliases: [],
    };
    const ctx: RenderContext = { user: identity };
    const event = gmailEvent({ type: "email_sent", sender: "vkaminski@aol.com", to: ["alice@x.com"], subject: "Test" });
    const out = renderTimeline([event], 0, ctx);
    expect(out).toContain("vkaminski sent an email to alice@x.com");
    expect(out).not.toContain("@aol.com sent");
  });
});
