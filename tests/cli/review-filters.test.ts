import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runReviewFilters } from "../../src/cli/commands/review-filters";
import { loadConfig, resetConfigCache } from "../../src/config";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-review-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache();
});

afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

describe("runReviewFilters json mode", () => {
  test("gmail: writes default_hide rows to config", async () => {
    const reportDir = join(scratch, "scan-reports");
    mkdirSync(reportDir, { recursive: true });
    const report = {
      source: "gmail",
      scanned_ts: 1_700_000_000,
      window_days: 14,
      total_messages: 42,
      senders: [
        {
          sender: "news@substack.com",
          domain: "substack.com",
          count: 30,
          has_list_unsubscribe: 1,
          has_precedence_bulk: 1,
          has_auto_submitted: 0,
          list_ids: ["<news>"],
          sample_subjects: ["weekly"],
          user_replied: false,
          score: 85,
          default_hide: true,
        },
        {
          sender: "boss@work.com",
          domain: "work.com",
          count: 5,
          has_list_unsubscribe: 0,
          has_precedence_bulk: 0,
          has_auto_submitted: 0,
          list_ids: [],
          sample_subjects: ["meeting"],
          user_replied: true,
          score: 0,
          default_hide: false,
        },
      ],
    };
    writeFileSync(join(reportDir, "gmail-1700000000.json"), JSON.stringify(report));
    await runReviewFilters({ source: "gmail", json: true, _scanReportDir: reportDir });
    resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.filter_rules).toHaveLength(1);
    expect(cfg.filter_rules![0]!.match.value).toBe("news@substack.com");
  });
});
