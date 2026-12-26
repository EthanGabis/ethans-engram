import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_CONFIG, _resetConfigCacheForTest } from "../../src/config";
import { runFilterSet } from "../../src/cli/commands/filter-set";

let saved: string | undefined;
afterEach(() => {
  if (saved === undefined) delete process.env.ENGRAM_CONFIG;
  else process.env.ENGRAM_CONFIG = saved;
  _resetConfigCacheForTest();
});

function tmpConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "filter-set-"));
  const p = join(dir, "config.json");
  writeFileSync(p, JSON.stringify({ ...DEFAULT_CONFIG }));
  saved = process.env.ENGRAM_CONFIG;
  process.env.ENGRAM_CONFIG = p;
  _resetConfigCacheForTest();
  return p;
}

describe("runFilterSet (gmail)", () => {
  it("hide writes a sender_email rule; show removes it (case-insensitive)", async () => {
    const p = tmpConfig();
    const r1 = await runFilterSet({ source: "gmail", value: "Spam@Bulk.com", decision: "hide" });
    expect(r1.action).toBe("hidden");
    let cfg = JSON.parse(readFileSync(p, "utf8"));
    expect((cfg.filter_rules ?? []).some((r: any) => r.match.value === "spam@bulk.com")).toBe(true);

    const r2 = await runFilterSet({ source: "gmail", value: "spam@bulk.com", decision: "show" });
    expect(r2.action).toBe("shown");
    cfg = JSON.parse(readFileSync(p, "utf8"));
    expect((cfg.filter_rules ?? []).some((r: any) => r.match.value === "spam@bulk.com")).toBe(false);
  });
});
