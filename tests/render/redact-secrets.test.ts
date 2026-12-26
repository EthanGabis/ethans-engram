// Tests for redactSecrets() + stripTrackingUrls() — the narrator-input scrubbers.
// Pure functions, no LLM, no DB, no I/O.
//
// redactSecrets covers the SHAPE-BASED secrets only: E.164 phones.
// (Pairing-code + Hebrew-bank patterns were DROPPED 2026-06-04 — no reliable
// shape, brittle; 2FA codes are handled by sender in renderGmail instead.)
// stripTrackingUrls replaces web links with their bare domain.
// Plus the critical NEGATIVES that must pass through untouched.

import { describe, test, expect } from "bun:test";
import { redactSecrets, stripTrackingUrls } from "../../src/render/redact";

describe("redactSecrets: POSITIVES (secrets must be scrubbed)", () => {
  test("E.164 phone → 'his phone number'", () => {
    const out = redactSecrets("+972500000123 called");
    expect(out).toContain("his phone number");
    expect(out).not.toContain("+972500000123");
    expect(out).not.toMatch(/\+972\d+/);
  });

  test("E.164 phone mid-sentence → scrubbed", () => {
    const out = redactSecrets("sent to +15551234567 by text");
    expect(out).toContain("his phone number");
    expect(out).not.toContain("+15551234567");
  });

});

describe("redactSecrets: NEGATIVES (must pass through untouched)", () => {
  test("commit SHA is untouched", () => {
    expect(redactSecrets("commit a573b47 fixed the bug")).toBe("commit a573b47 fixed the bug");
  });
  test("file path with line number is untouched", () => {
    expect(redactSecrets("see src/foo.ts:42 for details")).toBe("see src/foo.ts:42 for details");
  });
  test("PR id is untouched", () => {
    expect(redactSecrets("merged PR #482 into main")).toBe("merged PR #482 into main");
  });
  test("email address is untouched", () => {
    expect(redactSecrets("reply to alice@example.com about the plan")).toBe("reply to alice@example.com about the plan");
  });
  test("plain prose with no secrets is untouched", () => {
    const text = "Ethan reviewed the weekly plan and merged the branch.";
    expect(redactSecrets(text)).toBe(text);
  });
  test("empty string returns empty", () => {
    expect(redactSecrets("")).toBe("");
  });
  // Pairing-code redaction was dropped — "code <word>" must be fully untouched.
  test("'code review the plan' is untouched", () => {
    expect(redactSecrets("code review the plan")).toBe("code review the plan");
  });
  test("'pairing code C3NZ2449' is untouched (pairing redaction dropped)", () => {
    expect(redactSecrets("pairing code C3NZ2449")).toBe("pairing code C3NZ2449");
  });
  // Hebrew bank pattern was dropped — Hebrew banking text is untouched.
  test("Hebrew bank text is untouched (bank redaction dropped)", () => {
    expect(redactSecrets("מספר חשבון: 244144")).toBe("מספר חשבון: 244144");
  });
});

describe("stripTrackingUrls: replace web links with their domain", () => {
  test("tracking redirect URL → bare domain", () => {
    const out = stripTrackingUrls("notice at https://tracking.inflection.io/8d5e957f/gAAAAABp_QH8lbu now");
    expect(out).toBe("notice at tracking.inflection.io now");
  });
  test("URL with www + query string → domain only", () => {
    const out = stripTrackingUrls("view at https://www.linkedin.com/comm/mynetwork/?lipi=urn%3Ali&midToken=AQFe done");
    expect(out).toBe("view at linkedin.com done");
  });
  test("image URL with subdomain → keeps subdomain, drops path", () => {
    const out = stripTrackingUrls("image https://media.poalimnewsletter.co.il/x/y/nr_501.png");
    expect(out).toBe("image media.poalimnewsletter.co.il");
  });
  test("URL with explicit port → host without the port/path", () => {
    const out = stripTrackingUrls("https://content.maxfinance.max-finance.co.il:443/deliverirs/servl");
    expect(out).toBe("content.maxfinance.max-finance.co.il");
  });
  test("short URL → domain", () => {
    expect(stripTrackingUrls("link https://sms.hn/7ep978tl9xtr end")).toBe("link sms.hn end");
  });
});

describe("stripTrackingUrls: NEGATIVES (only http(s) links touched)", () => {
  test("file path is untouched (no http)", () => {
    expect(stripTrackingUrls("see src/foo.ts:42 and docs/plan.md")).toBe("see src/foo.ts:42 and docs/plan.md");
  });
  test("local file:// reference is untouched", () => {
    expect(stripTrackingUrls("opened file:///Users/x/a.html locally")).toBe("opened file:///Users/x/a.html locally");
  });
  test("commit SHA + plain prose untouched", () => {
    expect(stripTrackingUrls("commit a573b47 landed, all green")).toBe("commit a573b47 landed, all green");
  });
  test("empty string returns empty", () => {
    expect(stripTrackingUrls("")).toBe("");
  });
});
