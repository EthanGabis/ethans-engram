// A config file with a syntax error holds the user's hide rules. It must not be read as "no rules",
// and a write must not replace it.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, updateConfig, removeConfigKey, _resetConfigCacheForTest } from "../../src/config";
import { getRawEvents, insertEvent, openDb, searchRawEvents } from "../../src/db";
import { affectsNarration, invalidateFilterRuleCache } from "../../src/events/predicates";

const RULES = `"filter_rules": [{ "source": "gmail", "action": "hide", "match": { "kind": "sender_email", "value": "secret@example.com" } }]`;
const BROKEN = `{ ${RULES}, }`;
const MESSAGE = "is not valid JSON";

let dir: string;
let path: string;

function use(text: string) {
  writeFileSync(path, text);
  _resetConfigCacheForTest();
  invalidateFilterRuleCache();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-invalid-config-"));
  path = join(dir, "config.json");
  process.env.ENGRAM_CONFIG = path;
});

afterEach(() => {
  delete process.env.ENGRAM_CONFIG;
  _resetConfigCacheForTest();
  invalidateFilterRuleCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("a config file that is not valid JSON", () => {
  it.each([BROKEN, "[]", "null", ""])("loadConfig names the file: %p", (text) => {
    use(text);
    expect(() => loadConfig()).toThrow(MESSAGE);
    expect(() => loadConfig()).toThrow(path);
  });

  it("is not replaced by a write", async () => {
    use(BROKEN);
    await expect(updateConfig("model", "other")).rejects.toThrow(MESSAGE);
    await expect(removeConfigKey("model")).rejects.toThrow(MESSAGE);
    expect(readFileSync(path, "utf-8")).toBe(BROKEN);
  });

  it("does not show or narrate the events that a rule hides", () => {
    const db = openDb(":memory:");
    const hidden = {
      ts: 1_780_000_000, source: "gmail", type: "email_received",
      payload: { sender: "secret@example.com", subject: "budget", message_id: "m1" }, subjects: [],
    } as const;
    use(`{ ${RULES} }`);
    insertEvent(db, hidden as any);
    expect(getRawEvents(db)).toHaveLength(0);
    expect(searchRawEvents(db, "budget")).toHaveLength(0);
    expect(affectsNarration(hidden as any)).toBe(false);

    use(BROKEN);
    expect(() => getRawEvents(db)).toThrow(MESSAGE);
    expect(() => affectsNarration(hidden as any)).toThrow(MESSAGE);
  });
});
