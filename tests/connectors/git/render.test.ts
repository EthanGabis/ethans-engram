// Git renderer tests. Dual-shape prose:
//   ACTIVE   (e.active=true && journalKeeper resolved) → "${name} committed to ${repo}: \"${msg}\"${stats}"
//   PASSIVE  (otherwise)                               → "${authorLabel} committed to ${repo}: \"${msg}\"${stats}"
// authorLabel falls back: author_name → local-part(author_email) → author_email → "Someone".
// Stats suffix " (+I -D across N file[s])" is omitted when files_changed=0.

import { describe, it, expect } from "bun:test";
import { gitRenderer } from "../../../src/connectors/git/render";
import type { Event, UserIdentity } from "../../../src/types";

function mkUser(name: string = "Ethan"): UserIdentity {
  return { primary: { email: "ethan@example.com", name }, aliases: [] };
}

function commit(payload: Record<string, unknown>, active: boolean): Event {
  return { ts: 1_780_000_000, source: "git", type: "commit_pushed", payload, subjects: [], active };
}

describe("gitRenderer — ACTIVE shape (user's own commit)", () => {
  it("e.active=true + ctx.user → journalKeeper as subject", () => {
    const e = commit({
      repo: "engram",
      message: "wire up renderers",
      author_name: "Ethan G",
      author_email: "ethan@example.com",
      files_changed: 3,
      insertions: 42,
      deletions: 7,
    }, true);
    const out = gitRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan committed to engram: "wire up renderers" (+42 -7 across 3 files)`);
  });

  it("single-file stats use 'file' singular", () => {
    const e = commit({
      repo: "engram",
      message: "tiny fix",
      files_changed: 1,
      insertions: 1,
      deletions: 1,
    }, true);
    const out = gitRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan committed to engram: "tiny fix" (+1 -1 across 1 file)`);
  });
});

describe("gitRenderer — PASSIVE shape (teammate or no identity)", () => {
  it("e.active=false + author_name → author named as subject", () => {
    const e = commit({
      repo: "engram",
      message: "third-party fix",
      author_name: "Alice",
      author_email: "alice@coop.com",
      files_changed: 2,
      insertions: 5,
      deletions: 1,
    }, false);
    const out = gitRenderer(e, { user: mkUser() });
    expect(out).toBe(`Alice committed to engram: "third-party fix" (+5 -1 across 2 files)`);
  });

  it("e.active=false + no author_name → falls back to email local-part", () => {
    const e = commit({
      repo: "engram",
      message: "fix",
      author_email: "carol@somewhere.com",
      files_changed: 1,
      insertions: 1,
      deletions: 0,
    }, false);
    const out = gitRenderer(e, { user: mkUser() });
    expect(out).toBe(`carol committed to engram: "fix" (+1 -0 across 1 file)`);
  });

  it("e.active=true + NO ctx.user → falls back to PASSIVE (author-based)", () => {
    // journalKeeper resolves to null without a user identity → renderer skips
    // the ACTIVE branch entirely and uses author_name as subject.
    const e = commit({
      repo: "engram",
      message: "anon commit",
      author_name: "Ethan G",
      author_email: "ethan@example.com",
      files_changed: 1,
      insertions: 3,
      deletions: 0,
    }, true);
    const out = gitRenderer(e, {});
    expect(out).toBe(`Ethan G committed to engram: "anon commit" (+3 -0 across 1 file)`);
  });

  it("empty stats (files_changed=0) → omits stats suffix entirely", () => {
    const e = commit({
      repo: "engram",
      message: "empty",
      files_changed: 0,
      insertions: 0,
      deletions: 0,
    }, true);
    const out = gitRenderer(e, { user: mkUser() });
    expect(out).toBe(`Ethan committed to engram: "empty"`);
  });
});
