import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/db";
import { writeNote } from "../../src/verbs/write-helpers";

const SESSION = "s_test";

function freshDb() {
  return openDb(":memory:");
}

function getPayload(db: ReturnType<typeof freshDb>, naturalId: string): Record<string, unknown> {
  const row = db.query<{ payload: string }, [string]>(
    "SELECT payload FROM raw_events WHERE natural_id = ?",
  ).get(naturalId);
  if (!row) throw new Error(`no row for natural_id=${naturalId}`);
  return JSON.parse(row.payload);
}

describe("writeNote aliasMeta", () => {
  it("alias + aliasMeta scope=user spreads all fields into payload", () => {
    const db = freshDb();
    const result = writeNote(db, SESSION, {
      type: "alias",
      text: "pmarlowe@example.net = p.marlowe@example.com → Paul Marlowe",
      aliasMeta: {
        scope: "user",
        primary: "p.marlowe@example.com",
        alias_kind: "email",
        alias_value: "pmarlowe@example.net",
        display_name: "Paul Marlowe",
      },
    });
    const payload = getPayload(db, result.natural_id);
    expect(payload.scope).toBe("user");
    expect(payload.primary).toBe("p.marlowe@example.com");
    expect(payload.alias_kind).toBe("email");
    expect(payload.alias_value).toBe("pmarlowe@example.net");
    expect(payload.display_name).toBe("Paul Marlowe");
    expect(payload.kind).toBe("alias");
    expect(payload.text).toBeTruthy();
  });

  it("alias + NO aliasMeta produces baseline payload only", () => {
    const db = freshDb();
    const result = writeNote(db, SESSION, {
      type: "alias",
      text: "plain alias note",
    });
    const payload = getPayload(db, result.natural_id);
    expect(payload.scope).toBeUndefined();
    expect(payload.primary).toBeUndefined();
    expect(payload.alias_kind).toBeUndefined();
    expect(payload.alias_value).toBeUndefined();
    expect(payload.display_name).toBeUndefined();
    expect(payload.text).toBe("plain alias note");
    expect(payload.kind).toBe("alias");
  });

  it("alias + aliasMeta WITHOUT display_name omits display_name key", () => {
    const db = freshDb();
    const result = writeNote(db, SESSION, {
      type: "alias",
      text: "no-display-name alias",
      aliasMeta: {
        scope: "other",
        primary: "primary@example.com",
        alias_kind: "name",
        alias_value: "Pat",
      },
    });
    const payload = getPayload(db, result.natural_id);
    expect(payload.scope).toBe("other");
    expect(payload.primary).toBe("primary@example.com");
    expect(payload.alias_kind).toBe("name");
    expect(payload.alias_value).toBe("Pat");
    expect(Object.prototype.hasOwnProperty.call(payload, "display_name")).toBe(false);
  });

  it("two writes with identical text+refs but different aliasMeta dedupe to same natural_id", () => {
    const db = freshDb();
    const text = "dedup-target@x.com = canonical@x.com";
    const result1 = writeNote(db, SESSION, {
      type: "alias",
      text,
      aliasMeta: {
        scope: "user",
        primary: "canonical@x.com",
        alias_kind: "email",
        alias_value: "dedup-target@x.com",
        display_name: "First Write",
      },
    });
    const result2 = writeNote(db, SESSION, {
      type: "alias",
      text,
      aliasMeta: {
        scope: "other",
        primary: "canonical@x.com",
        alias_kind: "email",
        alias_value: "dedup-target@x.com",
        display_name: "Second Write — different meta",
      },
    });
    expect(result1.natural_id).toBe(result2.natural_id);
    expect(result2.dirtied_count).toBe(0);
    const rows = db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM raw_events WHERE natural_id = ?",
      )
      .get(result1.natural_id);
    expect(rows?.count).toBe(1);
  });

  it("non-alias type with aliasMeta ignores aliasMeta (payload clean)", () => {
    const db = freshDb();
    const result = writeNote(db, SESSION, {
      type: "decision",
      text: "We decided to use email-first identity",
      aliasMeta: {
        scope: "user",
        primary: "someone@example.com",
        alias_kind: "email",
        alias_value: "alt@example.com",
        display_name: "Should Not Appear",
      },
    });
    const payload = getPayload(db, result.natural_id);
    expect(payload.scope).toBeUndefined();
    expect(payload.primary).toBeUndefined();
    expect(payload.alias_kind).toBeUndefined();
    expect(payload.alias_value).toBeUndefined();
    expect(payload.display_name).toBeUndefined();
    expect(payload.kind).toBe("decision");
  });
});
