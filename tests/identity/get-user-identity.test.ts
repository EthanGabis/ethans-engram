import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb, insertEvent } from "../../src/db";
import { resetConfigCache } from "../../src/config";
import { getUserIdentity } from "../../src/identity";
import type { Event } from "../../src/types";

const BASE_EMAIL = "p.marlowe@example.com";
const BASE_NAME = "Paul Marlowe";

function makeAliasEvent(overrides: Partial<{
  ts: number;
  scope: string;
  primary: string;
  alias_kind: string;
  alias_value: string;
  note_id: string;
}>): Event {
  return {
    ts: overrides.ts ?? 1000,
    source: "agent",
    type: "note_alias",
    payload: {
      text: `${overrides.alias_value ?? "pmarlowe@example.net"} = ${overrides.primary ?? BASE_EMAIL}`,
      kind: "alias",
      note_id: overrides.note_id ?? "n_test1",
      session_id: "test",
      scope: overrides.scope ?? "user",
      primary: overrides.primary ?? BASE_EMAIL,
      alias_kind: overrides.alias_kind ?? "email",
      alias_value: overrides.alias_value ?? "pmarlowe@example.net",
      display_name: BASE_NAME,
    },
    subjects: [],
  };
}

describe("getUserIdentity", () => {
  let tmpDir: string;
  let origConfigEnv: string | undefined;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = join(tmpdir(), `engram-identity-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    origConfigEnv = process.env.ENGRAM_CONFIG;
  });

  afterEach(() => {
    resetConfigCache();
    rmSync(tmpDir, { recursive: true, force: true });
    if (origConfigEnv === undefined) {
      delete process.env.ENGRAM_CONFIG;
    } else {
      process.env.ENGRAM_CONFIG = origConfigEnv;
    }
  });

  function setConfigWithPrimary(dir: string, email: string, name?: string) {
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      user: {
        primary: { email, ...(name ? { name } : {}) },
        timezone: "UTC",
      },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    process.env.ENGRAM_CONFIG = cfgPath;
    resetConfigCache();
  }

  it("empty DB + no config primary → returns null", () => {
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    process.env.ENGRAM_CONFIG = cfgPath;
    resetConfigCache();
    const db = openDb(":memory:");
    expect(getUserIdentity(db)).toBeNull();
  });

  it("config primary set + no notes → primary preserved, aliases empty", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    const id = getUserIdentity(db);
    expect(id).not.toBeNull();
    expect(id!.primary.email).toBe(BASE_EMAIL);
    expect(id!.primary.name).toBe(BASE_NAME);
    expect(id!.aliases).toEqual([]);
  });

  it("config primary + matching note_alias → 1 alias with correct fields", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    insertEvent(db, makeAliasEvent({ note_id: "n_test1", alias_value: "pmarlowe@example.net" }));
    const id = getUserIdentity(db);
    expect(id).not.toBeNull();
    expect(id!.aliases).toHaveLength(1);
    expect(id!.aliases[0]!.value).toBe("pmarlowe@example.net");
    expect(id!.aliases[0]!.source).toBe("note");
    expect(id!.aliases[0]!.note_id).toBe("n_test1");
  });

  it("note with scope='other' → ignored", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    insertEvent(db, makeAliasEvent({ scope: "other" }));
    const id = getUserIdentity(db);
    expect(id!.aliases).toHaveLength(0);
  });

  it("note with mismatched primary → ignored", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    insertEvent(db, makeAliasEvent({ primary: "someone-else@example.com" }));
    const id = getUserIdentity(db);
    expect(id!.aliases).toHaveLength(0);
  });

  it("two duplicate aliases (same kind+value) → deduped, earliest (ts=100) wins", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    insertEvent(db, makeAliasEvent({ ts: 100, note_id: "n_early", alias_value: "pmarlowe@example.net" }));
    insertEvent(db, makeAliasEvent({ ts: 200, note_id: "n_late", alias_value: "pmarlowe@example.net" }));
    const id = getUserIdentity(db);
    expect(id!.aliases).toHaveLength(1);
    expect(id!.aliases[0]!.ts).toBe(100);
    expect(id!.aliases[0]!.note_id).toBe("n_early");
  });

  it("case-insensitive primary matching: note primary uppercase → matches config lowercase", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL.toLowerCase(), BASE_NAME);
    const db = openDb(":memory:");
    insertEvent(db, makeAliasEvent({ primary: "P.Marlowe@Example.com", alias_value: "pmarlowe@example.net" }));
    const id = getUserIdentity(db);
    expect(id!.aliases).toHaveLength(1);
    expect(id!.aliases[0]!.value).toBe("pmarlowe@example.net");
  });

  it("100+ note_alias events → returns within a second", () => {
    setConfigWithPrimary(tmpDir, BASE_EMAIL, BASE_NAME);
    const db = openDb(":memory:");
    for (let i = 0; i < 120; i++) {
      insertEvent(db, makeAliasEvent({
        ts: 1000 + i,
        note_id: `n_perf_${i}`,
        alias_value: `alias${i}@example.com`,
        scope: i % 3 === 0 ? "user" : "other",
        primary: i % 5 === 0 ? "wrong@example.com" : BASE_EMAIL,
      }));
    }
    const start = performance.now();
    getUserIdentity(db);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
  });
});
