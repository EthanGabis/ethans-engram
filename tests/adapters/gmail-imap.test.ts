// Tests for the gmail IMAP adapter (src/connectors/gmail/adapter.ts).
// Uses in-process invocation via runGmailAdapter() with an injectable
// ImapClientFactory so no real IMAP connection is made and mock.module
// subprocess issues are avoided entirely.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runGmailAdapter } from "../../src/connectors/gmail/adapter";
import type { ImapClient, ImapClientFactory } from "../../src/connectors/gmail/adapter";

// ---------------------------------------------------------------------------
// Canned message fixtures
// ---------------------------------------------------------------------------

const USER_EMAIL = "testuser@gmail.com";

const CANNED_MESSAGES = [
  {
    uid: 1,
    envelope: {
      date: new Date("2024-01-10T10:00:00Z"),
      subject: "Hello from outside",
      from: [{ address: "sender@example.com" }],
      to: [{ address: USER_EMAIL }],
      messageId: "<msg1@example.com>",
    },
    source: Buffer.from("From: sender@example.com\nTo: testuser@gmail.com\nSubject: Hello from outside\n\nBody"),
    threadId: "thread-001",
  },
  {
    uid: 2,
    envelope: {
      date: new Date("2024-01-11T12:00:00Z"),
      subject: "Reply from user",
      from: [{ address: USER_EMAIL }],
      to: [{ address: "sender@example.com" }],
      messageId: "<msg2@example.com>",
    },
    source: Buffer.from("From: testuser@gmail.com\nTo: sender@example.com\nSubject: Reply from user\n\nBody"),
    threadId: "thread-001",
  },
  {
    uid: 3,
    envelope: {
      date: new Date("2024-01-20T08:00:00Z"),
      subject: "New thread",
      from: [{ address: "other@example.com" }],
      to: [{ address: USER_EMAIL }],
      messageId: "<msg3@example.com>",
    },
    source: Buffer.from("From: other@example.com\nTo: testuser@gmail.com\nSubject: New thread\n\nBody"),
    threadId: "thread-002",
  },
];

// ---------------------------------------------------------------------------
// In-process IMAP mock factory
// ---------------------------------------------------------------------------

let stubbedMessages = CANNED_MESSAGES;
let imapConstructorCalls: unknown[] = [];

function makeMockImapFactory(): ImapClientFactory {
  return (config) => {
    imapConstructorCalls.push(config);
    const client: ImapClient = {
      async connect() {},
      async getMailboxLock(_folder: string) {
        return { release() {} };
      },
      async search(_query: unknown, _opts?: unknown): Promise<number[]> {
        return stubbedMessages.map((m) => m.uid);
      },
      async *fetch(uids: number[], _opts: unknown) {
        for (const uid of uids) {
          const msg = stubbedMessages.find((m) => m.uid === uid);
          if (msg) yield msg;
        }
      },
      async logout() {},
    };
    return client;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCredsFile(dir: string, email = USER_EMAIL): string {
  const engramDir = join(dir, ".engram");
  mkdirSync(engramDir, { recursive: true });
  const credPath = join(engramDir, "gmail.creds.json");
  writeFileSync(
    credPath,
    JSON.stringify({
      user: email,
      host: "imap.gmail.com",
      port: 993,
      app_password: "xxxx xxxx xxxx xxxx",
      created_ts: 1776600000,
      folder: "[Gmail]/All Mail",
    }),
    { mode: 0o600 },
  );
  return credPath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("gmail IMAP adapter — happy path", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "engram-test-"));
    imapConstructorCalls = [];
    stubbedMessages = CANNED_MESSAGES;
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  test("3 canned messages → 3 events", async () => {
    const credsFile = makeCredsFile(tmpHome);
    process.env.ENGRAM_GMAIL_CREDS = credsFile;
    const sinceTs = Math.floor(new Date("2024-01-01T00:00:00Z").getTime() / 1000);
    const untilTs = Math.floor(new Date("2024-02-01T00:00:00Z").getTime() / 1000);

    const { events } = await runGmailAdapter({
      argv: ["--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      makeImapClient: makeMockImapFactory(),
    });
    delete process.env.ENGRAM_GMAIL_CREDS;

    expect(events.length).toBe(3);
    for (const event of events) {
      expect(event.source).toBe("gmail");
      expect(["email_sent", "email_received"]).toContain(event.type);
      expect(event.payload.message_id).toBeTruthy();
      expect(Array.isArray(event.subjects)).toBe(true);
    }
  });

  test("sentByUser detection — from=user is email_sent, from=other is email_received", async () => {
    const credsFile = makeCredsFile(tmpHome);
    process.env.ENGRAM_GMAIL_CREDS = credsFile;
    const sinceTs = Math.floor(new Date("2024-01-01T00:00:00Z").getTime() / 1000);
    const untilTs = Math.floor(new Date("2024-02-01T00:00:00Z").getTime() / 1000);

    const { events } = await runGmailAdapter({
      argv: ["--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      makeImapClient: makeMockImapFactory(),
    });
    delete process.env.ENGRAM_GMAIL_CREDS;

    const sentEvents = events.filter((e) => e.type === "email_sent");
    const receivedEvents = events.filter((e) => e.type === "email_received");

    // msg2 is from USER_EMAIL → email_sent; msg1 + msg3 are from others → email_received
    expect(sentEvents.length).toBe(1);
    expect(receivedEvents.length).toBe(2);
  });
});

describe("gmail IMAP adapter — failed search", () => {
  // ImapFlow returns false when the server rejects the search or the connection ends. An empty
  // result is [].
  test.each([
    ["returns false", async () => false as const],
    ["throws", async () => { throw new Error("connection lost"); }],
  ])("is an error when the search %s", async (_name, search) => {
    const home = mkdtempSync(join(tmpdir(), "engram-test-"));
    process.env.ENGRAM_GMAIL_CREDS = makeCredsFile(home);
    try {
      const makeImapClient: ImapClientFactory = (config) => ({ ...makeMockImapFactory()(config), search });
      await expect(runGmailAdapter({ argv: [], makeImapClient })).rejects.toThrow("search failed");
    } finally {
      delete process.env.ENGRAM_GMAIL_CREDS;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("gmail IMAP adapter — missing creds", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "engram-test-"));
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
    delete process.env.ENGRAM_GMAIL_CREDS;
  });

  test("no creds file → returns empty events (exits 0 equivalent)", async () => {
    // Point ENGRAM_GMAIL_CREDS at a non-existent path; no fixture path either
    process.env.ENGRAM_GMAIL_CREDS = join(tmpHome, ".engram", "gmail.creds.json");

    const { events } = await runGmailAdapter({ argv: [] });

    expect(events.length).toBe(0);
  });
});

describe("gmail IMAP adapter — window filter", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "engram-test-"));
    stubbedMessages = CANNED_MESSAGES; // 3 messages spanning Jan 10, 11, 20
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
    delete process.env.ENGRAM_GMAIL_CREDS;
  });

  test("window [Jan 10, Jan 15] emits only first two messages", async () => {
    const credsFile = makeCredsFile(tmpHome);
    process.env.ENGRAM_GMAIL_CREDS = credsFile;
    // msg1=Jan10, msg2=Jan11 are in window; msg3=Jan20 is outside
    const sinceTs = Math.floor(new Date("2024-01-09T00:00:00Z").getTime() / 1000);
    const untilTs = Math.floor(new Date("2024-01-15T00:00:00Z").getTime() / 1000);

    const { events } = await runGmailAdapter({
      argv: ["--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      makeImapClient: makeMockImapFactory(),
    });

    expect(events.length).toBe(2);
    for (const event of events) {
      expect(event.ts).toBeGreaterThanOrEqual(sinceTs);
      expect(event.ts).toBeLessThanOrEqual(untilTs);
    }
  });
});

describe("gmail IMAP adapter — fixture mode backward-compat", () => {
  let tmpHome: string;
  let fixtureDir: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "engram-test-"));
    fixtureDir = mkdtempSync(join(tmpdir(), "engram-fixture-"));
    imapConstructorCalls = [];
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
    delete process.env.ENGRAM_GMAIL_CREDS;
  });

  test("--fixture <path> skips IMAP, reads from fixture file, ImapFlow never constructed", async () => {
    // Write a minimal fixture file in the correct gmailIngestor.normalize() shape:
    // { threads: [{ id, messages: [{ date, sender, subject, snippet, toRecipients }] }] }
    const fixturePath = join(fixtureDir, "threads.json");
    writeFileSync(
      fixturePath,
      JSON.stringify({
        threads: [
          {
            id: "thread-fixture-1",
            messages: [
              {
                id: "fix-msg-1",
                date: new Date("2024-01-05T10:00:00Z").toISOString(),
                sender: "fixture@example.com",
                subject: "Fixture email",
                snippet: "fixture email body",
                toRecipients: [USER_EMAIL],
              },
            ],
          },
        ],
      }),
    );

    const sinceTs = Math.floor(new Date("2024-01-01T00:00:00Z").getTime() / 1000);
    const untilTs = Math.floor(new Date("2024-02-01T00:00:00Z").getTime() / 1000);

    process.env.ENGRAM_GMAIL_CREDS = join(tmpHome, ".engram", "does-not-exist.json");

    const mockFactory = makeMockImapFactory();
    const { events } = await runGmailAdapter({
      argv: ["--fixture", fixturePath, "--since-ts", String(sinceTs), "--until-ts", String(untilTs)],
      makeImapClient: mockFactory,
    });

    // ImapFlow factory must NOT have been called (fixture path bypasses IMAP)
    expect(imapConstructorCalls.length).toBe(0);
    expect(events.length).toBeGreaterThan(0);

    for (const event of events) {
      expect(event.source).toBe("gmail");
    }
  });
});
