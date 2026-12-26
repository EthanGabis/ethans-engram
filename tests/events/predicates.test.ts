import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  affectsNarration,
  INFRASTRUCTURE_TYPES,
  DISPLAYABLE_EVENT_SQL,
  isDisplayableEvent,
  invalidateFilterRuleCache,
} from "../../src/events/predicates";
import { _resetConfigCacheForTest } from "../../src/config";

// Helper: invalidate BOTH the predicate's filter-rule cache AND the
// underlying loadConfig cache. Tests that swap ENGRAM_CONFIG between cases
// need both — invalidateFilterRuleCache alone drops only the inner cache,
// while loadConfig would still return its module-level cached value.
function resetAllCaches(): void {
  invalidateFilterRuleCache();
  _resetConfigCacheForTest();
}

describe("affectsNarration", () => {
  it("returns false for agent/agent_read (existing behavior preserved)", () => {
    expect(affectsNarration({ source: "agent", type: "agent_read" })).toBe(false);
  });

  it("returns true for unrelated source/type combinations", () => {
    expect(affectsNarration({ source: "gmail", type: "email_received" })).toBe(true);
  });
});

describe("INFRASTRUCTURE_TYPES", () => {
  it("includes agent_read (existing)", () => {
    expect(INFRASTRUCTURE_TYPES.has("agent_read")).toBe(true);
  });

  it("excludes a normal event type", () => {
    expect(INFRASTRUCTURE_TYPES.has("message_received")).toBe(false);
  });
});

describe("isDisplayableEvent", () => {
  it("excludes agent_read from display", () => {
    expect(isDisplayableEvent({ type: "agent_read" })).toBe(false);
  });

  it("includes normal types in display", () => {
    expect(isDisplayableEvent({ type: "email_received" })).toBe(true);
  });
});

describe("DISPLAYABLE_EVENT_SQL", () => {
  it("contains agent_read", () => {
    expect(DISPLAYABLE_EVENT_SQL).toContain("agent_read");
  });
});

describe("affectsNarration — user filter_rules integration", () => {
  // The 2026-05-25 archive scan found 587 silently-broken legos caused by
  // affectsNarration ignoring filter_rules: cascade ran for filtered chats,
  // legos got created, narrator then queried getRawEvents → 0 events →
  // empty narration written as state='done'. This block guards the fix.

  function setupTempConfig(filterRules: any[]): string {
    const dir = mkdtempSync(join(tmpdir(), "engram-filter-test-"));
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ filter_rules: filterRules }));
    return cfgPath;
  }

  let savedEngramConfig: string | undefined;
  afterEach(() => {
    if (savedEngramConfig === undefined) delete process.env.ENGRAM_CONFIG;
    else process.env.ENGRAM_CONFIG = savedEngramConfig;
    resetAllCaches();
  });

  it("returns true for an email from a non-filtered sender", () => {
    savedEngramConfig = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = setupTempConfig([
      { source: "gmail", match: { kind: "sender_email", value: "spam@x.com" } },
    ]);
    resetAllCaches();
    expect(affectsNarration({
      source: "gmail",
      type: "email_received",
      payload: { sender: "other@x.com", subject: "hi" },
    })).toBe(true);
  });

  it("returns false for gmail email from filtered sender_email", () => {
    savedEngramConfig = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = setupTempConfig([
      { source: "gmail", match: { kind: "sender_email", value: "spam@marketing.com" } },
    ]);
    resetAllCaches();
    expect(affectsNarration({
      source: "gmail",
      type: "email_received",
      payload: { sender: "spam@marketing.com", subject: "sale" },
    })).toBe(false);
  });

  it("returns true when no payload is provided (backward-compat for test callers)", () => {
    // Production callers always pass payload; this is just to keep the
    // existing simple test signature working without forcing payload on it.
    expect(affectsNarration({ source: "gmail", type: "email_received" })).toBe(true);
  });

  it("invalidateFilterRuleCache forces re-read on next call", () => {
    savedEngramConfig = process.env.ENGRAM_CONFIG;
    // Round 1: no filter rules
    process.env.ENGRAM_CONFIG = setupTempConfig([]);
    resetAllCaches();
    expect(affectsNarration({
      source: "gmail",
      type: "email_received",
      payload: { sender: "watch@x.com" },
    })).toBe(true);
    // Round 2: add a rule, invalidate, expect false now
    process.env.ENGRAM_CONFIG = setupTempConfig([
      { source: "gmail", match: { kind: "sender_email", value: "watch@x.com" } },
    ]);
    resetAllCaches();
    expect(affectsNarration({
      source: "gmail",
      type: "email_received",
      payload: { sender: "watch@x.com" },
    })).toBe(false);
  });
});
