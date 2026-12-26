import { describe, expect, test } from "bun:test";
import { claudeIngestor } from "../../src/connectors/claude/normalize";
import { gitIngestor } from "../../src/connectors/git/normalize";
import { normalize as openclawNormalize, type OpenClawEntry } from "../../src/connectors/openclaw/normalize";

describe("active defaults", () => {
  test("claude events are always active", () => {
    const line = JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T10:00:00Z",
      sessionId: "sess1",
      message: { content: "hello" },
    });
    const events = claudeIngestor.normalize(line, { userActor: "ethan" });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.active).toBe(true);
    }
  });

  // Git commits are active iff the author's email is the journal-keeper's.
  // No userEmails ctx → safe legacy default of passive (must opt in explicitly).
  const gitDump = (authorEmail: string) => ({
    repos: [{
      repo: "Engram",
      commits: [{
        sha: "abc123",
        ts: 1735728000,
        author_email: authorEmail,
        author_name: "Author",
        message: "feat: add something",
        files_changed: 1,
        insertions: 5,
        deletions: 0,
      }],
    }],
  });

  test("git commit by user-email → active: true", () => {
    const events = gitIngestor.normalize(
      gitDump("ethan@example.com"),
      { userEmails: ["ethan@example.com"] },
    );
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.active).toBe(true);
    }
  });

  test("git commit by non-user-email → active: false", () => {
    const events = gitIngestor.normalize(
      gitDump("teammate@example.com"),
      { userEmails: ["ethan@example.com"] },
    );
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.active).toBe(false);
    }
  });

  test("git commit with no userEmails ctx → active: false (safe legacy default)", () => {
    const events = gitIngestor.normalize(gitDump("ethan@example.com"), {});
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.active).toBe(false);
    }
  });

  test("openclaw events are always active", () => {
    const entries: OpenClawEntry[] = [{
      type: "message",
      id: "e1",
      timestamp: "2026-01-01T10:00:00Z",
      message: { role: "user", content: "hey" },
    }];
    const events = openclawNormalize(entries, {
      sessionId: "sess1",
      agentId: "main",
      userActor: "ethan",
    });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.active).toBe(true);
    }
  });
});
