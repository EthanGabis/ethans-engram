import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadConfig,
  resetConfigCache,
  addFilterRules,
  removeFilterRule,
  getFilterRules,
  ruleKey,
  addFilterDismissed,
  removeFilterDismissed,
  isDismissed,
  type EngramConfig,
  type FilterRule,
} from "../../src/config";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-filter-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache(); // <-- critical: module-level cache leaks across tests otherwise
});

afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

function rule(overrides: Partial<FilterRule> = {}): FilterRule {
  return {
    source: "gmail",
    match: { kind: "sender_email", value: "noreply@example.com" },
    added_ts: 1_700_000_000,
    ...overrides,
  };
}

describe("filter_rules config", () => {
  test("getFilterRules returns [] when unset", () => {
    const cfg: EngramConfig = loadConfig();
    expect(getFilterRules(cfg)).toEqual([]);
  });

  test("addFilterRules appends and dedupes by key", async () => {
    const r1 = rule();
    const r2 = rule({ match: { kind: "sender_domain", value: "substack.com" } });
    await addFilterRules([r1, r2]);
    resetConfigCache();
    expect(loadConfig().filter_rules).toHaveLength(2);
    await addFilterRules([r1]); // duplicate
    resetConfigCache();
    expect(loadConfig().filter_rules).toHaveLength(2);
  });

  test("addFilterRules persists to disk via updateConfig under withConfigLock", async () => {
    await addFilterRules([rule()]);
    resetConfigCache();
    const reloaded = loadConfig();
    expect(reloaded.filter_rules).toHaveLength(1);
    expect(reloaded.filter_rules![0]!.match.value).toBe("noreply@example.com");
  });

  test("dedup ignores case differences", async () => {
    await addFilterRules([rule()]);
    await addFilterRules([
      rule({ match: { kind: "sender_email", value: "NoReply@Example.COM" } }),
    ]);
    resetConfigCache();
    expect(loadConfig().filter_rules).toHaveLength(1);
  });

  test("removeFilterRule strips by key", async () => {
    const r1 = rule();
    await addFilterRules([r1]);
    await removeFilterRule(ruleKey(r1));
    resetConfigCache();
    expect(loadConfig().filter_rules).toEqual([]);
  });
});

describe("filter_dismissed config", () => {
  test("dedupes by source + conversation_key (case-insensitive)", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "x@y.com", dismissed_ts: 1 },
    ]);
    await addFilterDismissed([
      { source: "gmail", conversation_key: "X@Y.COM", dismissed_ts: 2 },
    ]);
    resetConfigCache();
    expect(loadConfig().filter_dismissed).toHaveLength(1);
  });

  test("isDismissed honors source isolation", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "x@y.com", dismissed_ts: 1 },
    ]);
    resetConfigCache();
    const cfg = loadConfig();
    expect(isDismissed(cfg, "gmail", "x@y.com")).toBe(true);
    expect(isDismissed(cfg, "calendar", "x@y.com")).toBe(false);
  });

  test("isDismissed match is case-insensitive on the key", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "Mixed@Case.COM", dismissed_ts: 1 },
    ]);
    resetConfigCache();
    expect(isDismissed(loadConfig(), "gmail", "mixed@case.com")).toBe(true);
  });

  test("removeFilterDismissed strips by key (round-trip un-dismiss)", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "x@y.com", dismissed_ts: 1 },
    ]);
    await removeFilterDismissed("gmail:x@y.com");
    resetConfigCache();
    expect(loadConfig().filter_dismissed ?? []).toEqual([]);
  });
});
