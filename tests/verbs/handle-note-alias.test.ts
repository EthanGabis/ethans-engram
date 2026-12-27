import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../../src/db";
import { resetConfigCache } from "../../src/config";
import { handleNote } from "../../src/verbs/handlers";

let tmpDir: string;
let db: ReturnType<typeof openDb>;

let savedDb: string;

beforeEach(() => {
  resetConfigCache();
  tmpDir = join(tmpdir(), `engram-handle-note-alias-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  const cfgPath = join(tmpDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({
    user: { primary: { email: "p.marlowe@example.com", name: "Paul Marlowe" }, timezone: "UTC" },
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {},
  }));
  process.env.ENGRAM_CONFIG = cfgPath;
  const dbPath = join(tmpDir, "test.db");
  savedDb = process.env.ENGRAM_DB!;
  process.env.ENGRAM_DB = dbPath;
  db = openDb(dbPath);
});

afterEach(() => {
  resetConfigCache();
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.ENGRAM_CONFIG;
  process.env.ENGRAM_DB = savedDb;
});

function getInsertedPayload(noteId: string): Record<string, unknown> {
  const row = db.query(
    `SELECT payload FROM raw_events WHERE source='agent' AND json_extract(payload, '$.note_id') = ?`,
  ).get(noteId) as { payload: string } | undefined;
  if (!row) throw new Error(`no event found for note_id=${noteId}`);
  return JSON.parse(row.payload) as Record<string, unknown>;
}

describe("handleNote alias auto-scoping", () => {
  it("alias matching primary email — full equation with display name", () => {
    const r = handleNote(db, "test-session-1", {
      type: "alias",
      text: "pmarlowe@example.net = p.marlowe@example.com → Paul Marlowe",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    expect(payload.scope).toBe("user");
    expect(payload.primary).toBe("p.marlowe@example.com");
    expect(payload.alias_kind).toBe("email");
    expect(payload.alias_value).toBe("pmarlowe@example.net");
    expect(payload.display_name).toBe("Paul Marlowe");
  });

  it("alias NOT matching primary — scope is 'other'", () => {
    const r = handleNote(db, "test-session-2", {
      type: "alias",
      text: "alice@example.com = bob@example.com → Bob",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    expect(payload.scope).toBe("other");
    expect(payload.primary).toBe("bob@example.com");
    expect(payload.alias_kind).toBe("email");
    expect(payload.alias_value).toBe("alice@example.com");
    expect(payload.display_name).toBe("Bob");
  });

  it("equation without display name — no display_name key in payload", () => {
    const r = handleNote(db, "test-session-3", {
      type: "alias",
      text: "pmarlowe@example.net = p.marlowe@example.com",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    expect(payload.alias_value).toBe("pmarlowe@example.net");
    expect(payload.primary).toBe("p.marlowe@example.com");
    expect(payload.alias_kind).toBe("email");
    expect(payload.scope).toBeDefined();
    expect("display_name" in payload).toBe(false);
  });

  it("free-form alias text — no aliasMeta fields in payload", () => {
    const r = handleNote(db, "test-session-4", {
      type: "alias",
      text: "this team uses ABC Inc. as their company name",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    // legacy shape preserved
    expect(payload.text).toBeDefined();
    expect(payload.kind).toBe("alias");
    expect(payload.note_id).toBeDefined();
    expect(payload.session_id).toBeDefined();
    // aliasMeta fields must NOT be present
    expect("scope" in payload).toBe(false);
    expect("primary" in payload).toBe(false);
    expect("alias_kind" in payload).toBe(false);
    expect("alias_value" in payload).toBe(false);
  });

  it("case-insensitive primary match — scope is 'user'", () => {
    const r = handleNote(db, "test-session-5", {
      type: "alias",
      text: "vk = P.MARLOWE@EXAMPLE.COM → Paul",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    expect(payload.scope).toBe("user");
    expect(payload.alias_kind).toBe("name");
  });

  it("name-kind alias — alias_kind is 'name' when no @ in alias value", () => {
    const r = handleNote(db, "test-session-6", {
      type: "alias",
      text: "Paul = pmarlowe → Paul Marlowe",
      refs: [],
      autoRef: false,
    });
    const payload = getInsertedPayload(r._result.natural_id);
    expect(payload.alias_kind).toBe("name");
    expect(payload.alias_value).toBe("Paul");
    expect(payload.primary).toBe("pmarlowe");
    expect(payload.display_name).toBe("Paul Marlowe");
  });
});
