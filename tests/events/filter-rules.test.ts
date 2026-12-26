import { describe, expect, test } from "bun:test";
import {
  eventMatchesRule,
  eventIsHidden,
  compileRulesToSqlPredicate,
  type FilterableEvent,
} from "../../src/events/filter-rules";
import type { FilterRule } from "../../src/config";

const gmailEvt = (overrides: Partial<FilterableEvent["payload"]> = {}): FilterableEvent => ({
  source: "gmail",
  payload: { sender: "noreply@github.com", list_id: "<gh.notifications>", ...overrides },
});

const rule = (overrides: Partial<FilterRule> = {}): FilterRule => ({
  source: "gmail",
  match: { kind: "sender_email", value: "noreply@github.com" },
  added_ts: 1_700_000_000,
  ...overrides,
});

describe("eventMatchesRule", () => {
  test("sender_email exact match (case-insensitive)", () => {
    expect(eventMatchesRule(gmailEvt(), rule())).toBe(true);
    expect(eventMatchesRule(gmailEvt({ sender: "NoReply@GITHUB.COM" }), rule())).toBe(true);
  });
  test("sender_email rejects different source", () => {
    expect(eventMatchesRule({ ...gmailEvt(), source: "calendar" }, rule())).toBe(false);
  });
  test("sender_domain matches any local-part, case-insensitive", () => {
    const r = rule({ match: { kind: "sender_domain", value: "github.com" } });
    expect(eventMatchesRule(gmailEvt({ sender: "Alerts@GitHub.COM" }), r)).toBe(true);
    expect(eventMatchesRule(gmailEvt({ sender: "alerts@gitlab.com" }), r)).toBe(false);
  });
  test("sender_domain rejects domain-as-prefix attack", () => {
    const r = rule({ match: { kind: "sender_domain", value: "github.com" } });
    expect(eventMatchesRule(gmailEvt({ sender: "attacker@github.com.evil.com" }), r)).toBe(false);
  });
});

describe("eventIsHidden", () => {
  test("returns true on any rule match", () => {
    expect(eventIsHidden(gmailEvt(), [rule({ match: { kind: "sender_email", value: "x@y.com" } }), rule()])).toBe(true);
  });
  test("empty rules → never hidden", () => {
    expect(eventIsHidden(gmailEvt(), [])).toBe(false);
  });
});

describe("compileRulesToSqlPredicate", () => {
  test("empty → 1=1", () => {
    expect(compileRulesToSqlPredicate([])).toBe("1=1");
  });
  test("a rule kind from an old config is ignored, not compiled to invalid SQL", () => {
    const old = { source: "chat", match: { kind: "chat_id", value: "x" }, added_ts: 0 } as unknown as FilterRule;
    expect(compileRulesToSqlPredicate([old])).toBe("1=1");
  });
  test("uses e. alias and lowercases value", () => {
    const sql = compileRulesToSqlPredicate([rule({ match: { kind: "sender_email", value: "NoReply@X.com" } })]);
    expect(sql).toContain("e.source = 'gmail'");
    expect(sql).toContain("lower(coalesce(json_extract(e.payload, '$.sender'), ''))");
    expect(sql).toContain("'noreply@x.com'");
    expect(sql.startsWith("NOT (")).toBe(true);
  });
  test("sender_domain uses LIKE %@domain (anchored at end)", () => {
    const sql = compileRulesToSqlPredicate([
      rule({ match: { kind: "sender_domain", value: "Substack.com" } }),
    ]);
    expect(sql).toContain("LIKE '%@substack.com'");
    expect(sql).not.toContain("LIKE '%@substack.com%'"); // not greedy
  });
  test("escapes single quotes (SQL injection guard)", () => {
    const sql = compileRulesToSqlPredicate([
      rule({ match: { kind: "sender_email", value: "o'brien@x.com" } }),
    ]);
    expect(sql).toContain("'o''brien@x.com'");
  });
});
