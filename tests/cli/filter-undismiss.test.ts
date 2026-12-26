// runFilterUndismiss — reverses a `filter-decide … no`. Round-trips through
// the on-disk config under withConfigLock, exits 1 if no dismissal exists.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runFilterUndismiss } from "../../src/cli/commands/filter-undismiss";
import { addFilterDismissed, loadConfig, resetConfigCache } from "../../src/config";

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "engram-undismiss-"));
  process.env.ENGRAM_CONFIG = join(scratch, "config.json");
  resetConfigCache();
});
afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  resetConfigCache();
  rmSync(scratch, { recursive: true, force: true });
});

describe("runFilterUndismiss", () => {
  test("round-trip: dismiss then undismiss removes entry from config", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "x@y.com", dismissed_ts: 1 },
    ]);
    await runFilterUndismiss({ source: "gmail", key: "x@y.com" });
    resetConfigCache();
    expect(loadConfig().filter_dismissed ?? []).toEqual([]);
  });

  test("case-insensitive on the key", async () => {
    await addFilterDismissed([
      { source: "gmail", conversation_key: "Mixed@Case.COM", dismissed_ts: 1 },
    ]);
    await runFilterUndismiss({ source: "gmail", key: "mixed@case.com" });
    resetConfigCache();
    expect(loadConfig().filter_dismissed ?? []).toEqual([]);
  });

  test("unknown key => exits non-zero with stderr message", async () => {
    let stderrMsg = "";
    const origStderr = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (msg: any) => {
      stderrMsg += msg;
      return true;
    };
    let exitCode: number | undefined;
    const origExit = process.exit.bind(process);
    (process as any).exit = (code: number) => {
      exitCode = code;
      throw new Error("exit");
    };
    try {
      await runFilterUndismiss({ source: "gmail", key: "nobody@x.com" });
    } catch {
      // expected — exit throws
    } finally {
      (process.stderr as any).write = origStderr;
      (process as any).exit = origExit;
    }
    expect(exitCode).toBe(1);
    expect(stderrMsg).toContain("No dismissal found for gmail/nobody@x.com");
  });
});
