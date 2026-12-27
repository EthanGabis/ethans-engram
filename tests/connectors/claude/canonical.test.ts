// Which lines of a Claude transcript are on the live branch.
// A transcript is a uuid/parentUuid tree. When the user edits an earlier prompt, the tree forks and the
// old branch stays in the file. computeCanonicalUuids must keep the live branch of each compaction
// segment and report everything else as dead.

import { describe, expect, test } from "bun:test";
import { computeCanonicalUuids } from "../../../src/connectors/claude/canonical";
import { claudeIngestor } from "../../../src/connectors/claude/normalize";

const TS = "2026-06-10T12:00:00.000Z";

function line(o: Record<string, unknown>): string {
  return JSON.stringify({ timestamp: TS, sessionId: "s1", ...o });
}
function user(uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}): string {
  return line({ uuid, parentUuid, type: "user", message: { role: "user", content: text }, ...extra });
}
function assistant(uuid: string, parentUuid: string | null, text: string): string {
  return line({ uuid, parentUuid, type: "assistant", message: { role: "assistant", model: "claude-test-1", content: [{ type: "text", text }] } });
}

describe("computeCanonicalUuids", () => {
  test("escape-edit fork: pre-edit sibling and its descendants are dead", () => {
    const raw = [
      user("u1", null, "hello"),
      assistant("a1", "u1", "hi"),
      user("u2-typo", "a1", "fix the bgu"),       // sent, then escape-edited
      assistant("a2-dead", "u2-typo", "on it"),    // reply on the abandoned branch
      user("u2", "a1", "fix the bug"),             // the edit — same parent as the typo
      assistant("a2", "u2", "fixed"),
    ].join("\n");
    const { canonical, dead } = computeCanonicalUuids(raw);
    expect(dead).toEqual(new Set(["u2-typo", "a2-dead"]));
    for (const u of ["u1", "a1", "u2", "a2"]) expect(canonical.has(u)).toBe(true);
  });

  test("typed-then-discarded message (no resend) is dead", () => {
    const raw = [
      user("u1", null, "hello"),
      assistant("a1", "u1", "hi"),
      user("u-discarded", "a1", "never delivered"),
      user("u2", "a1", "actually, do this instead"),
      assistant("a2", "u2", "done"),
    ].join("\n");
    const { dead } = computeCanonicalUuids(raw);
    expect(dead).toEqual(new Set(["u-discarded"]));
  });

  test("compaction segments: pre-compact chain stays canonical (NOT walk-back-from-EOF)", () => {
    const raw = [
      user("u1", null, "pre-compact question"),
      assistant("a1", "u1", "pre-compact answer"),
      // compaction → new root (parentUuid null), chain restarts
      user("u2", null, "post-compact question"),
      assistant("a2", "u2", "post-compact answer"),
    ].join("\n");
    const { canonical, dead } = computeCanonicalUuids(raw);
    expect(dead.size).toBe(0);
    for (const u of ["u1", "a1", "u2", "a2"]) expect(canonical.has(u)).toBe(true);
  });

  test("stray late sibling does NOT kill the chain the conversation continued through", () => {
    const raw = [
      user("u1", null, "question"),
      assistant("a1", "u1", "answer"),
      user("u2", "a1", "follow-up"),
      assistant("a2", "u2", "reply"),
      // a stray system-ish line attached to the OLD parent a1, written later —
      // the naive "last sibling wins" rule would kill u2/a2 here.
      line({ uuid: "sys-late", parentUuid: "a1", type: "system" }),
      assistant("a3", "a2", "continuation"), // conversation continues through a2
    ].join("\n");
    const { canonical, dead } = computeCanonicalUuids(raw);
    for (const u of ["u1", "a1", "u2", "a2", "a3"]) expect(canonical.has(u)).toBe(true);
    expect(dead.has("sys-late")).toBe(true); // the stray leaf is the dead one
  });

  test("sidechain lines pass through as canonical and are never segment tails", () => {
    const raw = [
      user("u1", null, "main question"),
      assistant("a1", "u1", "main answer"),
      user("side-u", null, "subagent prompt", { isSidechain: true }),
      assistant("a2", "a1", "main continues"),
    ].join("\n");
    const { canonical, dead } = computeCanonicalUuids(raw);
    expect(canonical.has("side-u")).toBe(true);
    expect(dead.size).toBe(0);
    for (const u of ["u1", "a1", "a2"]) expect(canonical.has(u)).toBe(true);
  });

  test("empty / garbage input → empty sets", () => {
    expect(computeCanonicalUuids("").dead.size).toBe(0);
    expect(computeCanonicalUuids("not json\n{\"no\":\"uuid\"}").canonical.size).toBe(0);
  });
});

describe("computeCanonicalUuids — documented conservative edges", () => {
  test("sibling ROOTS are kept (a root starts a compaction segment, never a kill)", () => {
    // A root-level fork is indistinguishable from a compaction restart, and
    // killing sibling roots would false-tombstone everything before every
    // compaction. So a first-message escape-edit (both versions parentUuid
    // null) keeps BOTH — the rare dup atom is the accepted cost of never
    // mass-tombstoning. Deliberate; do not "fix" without a compaction marker.
    const raw = [
      user("u-first-typo", null, "helo"),
      user("u-first", null, "hello"),
      assistant("a1", "u-first", "hi"),
    ].join("\n");
    const { canonical, dead } = computeCanonicalUuids(raw);
    expect(dead.size).toBe(0);
    expect(canonical.has("u-first-typo")).toBe(true);
  });
});

describe("normalize + canonicalUuids gate", () => {
  const raw = [
    user("u0", null, "start"),
    assistant("a0", "u0", "ready"),
    user("u-typo", "a0", "fix the bgu please"),
    user("u-real", "a0", "fix the bug please"),
    assistant("a1", "u-real", "fixed it"),
  ].join("\n");

  test("without the set: legacy linear behavior (both user lines ingest)", () => {
    const events = claudeIngestor.normalize(raw, { userActor: "tester" });
    const texts = events.map((e) => (e.payload as any).text);
    expect(texts).toContain("fix the bgu please");
    expect(texts).toContain("fix the bug please");
  });

  test("with the set: dead-branch line never becomes an event", () => {
    const { canonical } = computeCanonicalUuids(raw);
    expect(canonical.has("u-typo")).toBe(false);
    const events = claudeIngestor.normalize(raw, { userActor: "tester", canonicalUuids: canonical });
    const texts = events.map((e) => (e.payload as any).text);
    expect(texts).not.toContain("fix the bgu please");
    expect(texts).toContain("fix the bug please");
    expect(texts).toContain("fixed it");
  });
});
