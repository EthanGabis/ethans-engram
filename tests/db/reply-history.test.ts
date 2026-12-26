import { describe, expect, test } from "bun:test";
import { openDb } from "../../src/db";
import { upsertReplyHistory, hasRepliedSince } from "../../src/db/reply-history";

describe("reply_history", () => {
  test("upsert keeps latest ts (MAX semantics)", () => {
    const db = openDb(":memory:");
    upsertReplyHistory(db, "gmail", "x@y.com", 1000);
    upsertReplyHistory(db, "gmail", "x@y.com", 500);   // older
    upsertReplyHistory(db, "gmail", "x@y.com", 2000);  // newer
    expect(hasRepliedSince(db, "gmail", "x@y.com", 1500)).toBe(true);
    expect(hasRepliedSince(db, "gmail", "x@y.com", 2500)).toBe(false);
  });

  test("source isolation", () => {
    const db = openDb(":memory:");
    upsertReplyHistory(db, "gmail", "shared-key", 1000);
    expect(hasRepliedSince(db, "calendar", "shared-key", 0)).toBe(false);
  });

  test("missing key → false", () => {
    const db = openDb(":memory:");
    expect(hasRepliedSince(db, "gmail", "never-replied@x.com", 0)).toBe(false);
  });
});
