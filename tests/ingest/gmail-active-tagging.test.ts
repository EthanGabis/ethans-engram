import { describe, expect, test } from "bun:test";
import { gmailIngestor } from "../../src/connectors/gmail/normalize";

const USER_EMAIL = "j.kaminski@enron.com";
const ctx = { userEmails: [USER_EMAIL] };

function makeThread(sender: string, to: string[], cc: string[] = [], msgId = "m1") {
  return {
    threads: [{
      id: "t1",
      messages: [{
        date: "2026-01-01T10:00:00Z",
        id: msgId,
        sender,
        subject: "Test",
        toRecipients: to,
        ccRecipients: cc,
      }],
    }],
  };
}

describe("gmail active tagging — normalize()", () => {
  test("sender is user → active", () => {
    const events = gmailIngestor.normalize(makeThread(USER_EMAIL, ["alice@x.com"]), ctx);
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(true);
  });

  test("user in to → active", () => {
    const events = gmailIngestor.normalize(makeThread("bob@y.com", [USER_EMAIL]), ctx);
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(true);
  });

  test("user only in cc → passive", () => {
    // cc is not considered "directly addressed"
    const events = gmailIngestor.normalize(makeThread("bob@y.com", ["alice@x.com"], [USER_EMAIL]), ctx);
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(false);
  });

  test("user not present at all → passive", () => {
    const events = gmailIngestor.normalize(makeThread("newsletter@x.com", ["mailing-list@x.com"]), ctx);
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(false);
  });
});

// ── New thread-based rule: userSentThreads opt-in ────────────────────────────
// These tests all pass `userSentThreads` in ctx to activate the new rule:
//   active = sentByUser || userHasRepliedInThread
// Without it (legacy tests above), the classifier falls back to
//   active = sentByUser || directlyAddressed
// This distinction is the core behavioral contract these tests exercise.
describe("gmail active tagging — new thread-based rule (userSentThreads)", () => {
  // ── Basic new-rule cases ──────────────────────────────────────────────────

  test("noreply@statuspage.io received, no prior sent in thread → passive", () => {
    // Old rule: user in 'to' → active=true.
    // New rule: no prior sent in thread → active=false.
    const events = gmailIngestor.normalize(
      makeThread("noreply@statuspage.io", [USER_EMAIL]),
      { userEmails: [USER_EMAIL], userSentThreads: new Set() },
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(false);
  });

  test("friend@gmail.com received, prior email_sent in same thread (DB set) → active", () => {
    // t1 is the thread id makeThread uses by default.
    const events = gmailIngestor.normalize(
      makeThread("friend@gmail.com", [USER_EMAIL]),
      { userEmails: [USER_EMAIL], userSentThreads: new Set(["t1"]) },
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(true);
  });

  test("friend@gmail.com received, NO prior sent in any thread → passive", () => {
    const events = gmailIngestor.normalize(
      makeThread("friend@gmail.com", [USER_EMAIL]),
      { userEmails: [USER_EMAIL], userSentThreads: new Set() },
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.active).toBe(false);
  });

  test("email_sent by user → active (regression: sentByUser still wins under new rule)", () => {
    const events = gmailIngestor.normalize(
      makeThread(USER_EMAIL, ["alice@x.com"]),
      { userEmails: [USER_EMAIL], userSentThreads: new Set() },
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("email_sent");
    expect(events[0]!.active).toBe(true);
  });

  test("email_received with no thread_id (defensive guard) → 0 events emitted", () => {
    // The normalize loop skips threads with a falsy/missing id entirely, so no
    // events are emitted at all.  This is unreachable in production (Gmail API
    // always provides threadId) but we guard the regression here.
    const data = {
      threads: [
        {
          // intentionally omit 'id' to simulate a threadId-less thread
          messages: [
            {
              date: "2026-01-01T10:00:00Z",
              id: "m1",
              sender: "friend@gmail.com",
              subject: "Threadless",
              toRecipients: [USER_EMAIL],
            },
          ],
        },
      ],
    };
    const events = gmailIngestor.normalize(data, {
      userEmails: [USER_EMAIL],
      userSentThreads: new Set(),
    });
    expect(events).toHaveLength(0);
  });

  // ── Two-pass order-independence (Opus C2 regression guard) ────────────────
  // The classifier runs a full Pass 1 scan before Pass 2 emission, so the
  // position of email_sent relative to email_received in the messages array
  // must not affect the active classification.
  test("reverse-chronological order: email_received before email_sent in array → both active", () => {
    const data = {
      threads: [
        {
          id: "t1",
          messages: [
            // email_received appears FIRST — the position that broke the prior
            // "mutate-Set-during-loop" implementation.
            {
              date: "2026-01-02T10:00:00Z",
              id: "m2",
              sender: "friend@gmail.com",
              subject: "Re: Test",
              toRecipients: [USER_EMAIL],
              ccRecipients: [] as string[],
            },
            // email_sent appears SECOND.
            {
              date: "2026-01-01T10:00:00Z",
              id: "m1",
              sender: USER_EMAIL,
              subject: "Test",
              toRecipients: ["friend@gmail.com"],
              ccRecipients: [] as string[],
            },
          ],
        },
      ],
    };
    // DB set is empty — only the batch scan (Pass 1) contributes the thread.
    const events = gmailIngestor.normalize(data, {
      userEmails: [USER_EMAIL],
      userSentThreads: new Set(),
    });
    expect(events).toHaveLength(2);
    const sent = events.find((e) => e.type === "email_sent")!;
    const received = events.find((e) => e.type === "email_received")!;
    expect(sent).toBeDefined();
    expect(received).toBeDefined();
    // Both active: sent because sentByUser=true, received because Pass 1
    // found the user's sent message in the SAME batch before Pass 2 ran.
    expect(sent.active).toBe(true);
    expect(received.active).toBe(true);
  });

  // ── Batch union (DB-derived + batch-derived) ──────────────────────────────
  test("email_sent + email_received in same fixture batch, same thread → received active", () => {
    // DB set is empty; the batch scan discovers the thread from the sent message.
    // Chronological order to keep this case distinct from the two-pass test above.
    const data = {
      threads: [
        {
          id: "t1",
          messages: [
            {
              date: "2026-01-01T10:00:00Z",
              id: "m1",
              sender: USER_EMAIL,
              subject: "Test",
              toRecipients: ["friend@gmail.com"],
              ccRecipients: [] as string[],
            },
            {
              date: "2026-01-02T10:00:00Z",
              id: "m2",
              sender: "friend@gmail.com",
              subject: "Re: Test",
              toRecipients: [USER_EMAIL],
              ccRecipients: [] as string[],
            },
          ],
        },
      ],
    };
    const events = gmailIngestor.normalize(data, {
      userEmails: [USER_EMAIL],
      userSentThreads: new Set(),
    });
    const sent = events.find((e) => e.type === "email_sent")!;
    const received = events.find((e) => e.type === "email_received")!;
    expect(sent.active).toBe(true);
    expect(received.active).toBe(true);
  });

  // ── Multiple threads in one batch ─────────────────────────────────────────
  test("mixed batch: user-sent thread active, non-user-sent thread passive", () => {
    const data = {
      threads: [
        {
          // Thread A: user sent first, then received a reply → received should
          // be active because the user is in this thread.
          id: "thread-A",
          messages: [
            {
              date: "2026-01-01T10:00:00Z",
              id: "mA1",
              sender: USER_EMAIL,
              subject: "Thread A",
              toRecipients: ["colleague@example.com"],
              ccRecipients: [] as string[],
            },
            {
              date: "2026-01-02T10:00:00Z",
              id: "mA2",
              sender: "colleague@example.com",
              subject: "Re: Thread A",
              toRecipients: [USER_EMAIL],
              ccRecipients: [] as string[],
            },
          ],
        },
        {
          // Thread B: newsletter, user never sent → received should be passive.
          id: "thread-B",
          messages: [
            {
              date: "2026-01-01T10:00:00Z",
              id: "mB1",
              sender: "newsletter@example.com",
              subject: "Thread B",
              toRecipients: ["list@example.com"],
              ccRecipients: [] as string[],
            },
          ],
        },
      ],
    };
    const events = gmailIngestor.normalize(data, {
      userEmails: [USER_EMAIL],
      userSentThreads: new Set(),
    });
    const receivedA = events.find(
      (e) => e.type === "email_received" && (e.payload as { thread_id: string }).thread_id === "thread-A",
    )!;
    const receivedB = events.find(
      (e) => (e.payload as { thread_id: string }).thread_id === "thread-B",
    )!;
    expect(receivedA).toBeDefined();
    expect(receivedB).toBeDefined();
    expect(receivedA.active).toBe(true);   // user replied in thread-A
    expect(receivedB.active).toBe(false);  // user never touched thread-B
  });

  // ── scripts/replay.ts golden — Opus C1 regression guard ──────────────────
  // Option (b): unit assertion directly against gmailIngestor.normalize() with
  // no userSentThreads (legacy ctx).  This is simpler and more reliable than
  // running the replay script end-to-end; it verifies the same behavioral
  // contract that replay.ts depends on (legacy fallback = directlyAddressed).
  //
  // scripts/replay.ts calls normalize() with { userEmails } and never passes
  // userSentThreads, so it gets the OLD rule. This test documents that
  // contract and will break loudly if the legacy fallback is accidentally
  // removed or changed.
  test("legacy ctx (no userSentThreads): user in 'to' → active (directlyAddressed rule preserved)", () => {
    // No userSentThreads → legacy rule: active = sentByUser || directlyAddressed
    const legacyCtx = { userEmails: [USER_EMAIL] };
    const events = gmailIngestor.normalize(makeThread("friend@gmail.com", [USER_EMAIL]), legacyCtx);
    expect(events).toHaveLength(1);
    // Under legacy rule: user is in 'to' → directlyAddressed=true → active
    expect(events[0]!.active).toBe(true);

    // Verify the new rule gives the OPPOSITE answer with the same data and an
    // empty userSentThreads.  This contrast makes the opt-in contract explicit.
    const newRuleCtx = { userEmails: [USER_EMAIL], userSentThreads: new Set<string>() };
    const eventsNew = gmailIngestor.normalize(makeThread("friend@gmail.com", [USER_EMAIL]), newRuleCtx);
    expect(eventsNew[0]!.active).toBe(false);
  });
});

describe("gmail active tagging — normalizeImap()", () => {
  test("sender is user → active", () => {
    const event = gmailIngestor.normalizeImap(
      {
        envelope: {
          date: "2026-01-01T10:00:00Z",
          messageId: "<msg1@x>",
          from: [{ address: USER_EMAIL }],
          to: [{ address: "alice@x.com" }],
        },
      },
      ctx,
    );
    expect(event).not.toBeNull();
    expect(event!.active).toBe(true);
  });

  test("user in to → active", () => {
    const event = gmailIngestor.normalizeImap(
      {
        envelope: {
          date: "2026-01-01T10:00:00Z",
          messageId: "<msg2@x>",
          from: [{ address: "bob@y.com" }],
          to: [{ address: USER_EMAIL }],
        },
      },
      ctx,
    );
    expect(event).not.toBeNull();
    expect(event!.active).toBe(true);
  });

  test("user only in cc → passive", () => {
    const event = gmailIngestor.normalizeImap(
      {
        envelope: {
          date: "2026-01-01T10:00:00Z",
          messageId: "<msg3@x>",
          from: [{ address: "bob@y.com" }],
          to: [{ address: "alice@x.com" }],
          cc: [{ address: USER_EMAIL }],
        },
      },
      ctx,
    );
    expect(event).not.toBeNull();
    expect(event!.active).toBe(false);
  });

  test("user not present → passive", () => {
    const event = gmailIngestor.normalizeImap(
      {
        envelope: {
          date: "2026-01-01T10:00:00Z",
          messageId: "<msg4@x>",
          from: [{ address: "newsletter@x.com" }],
          to: [{ address: "mailing-list@x.com" }],
        },
      },
      ctx,
    );
    expect(event).not.toBeNull();
    expect(event!.active).toBe(false);
  });

  // ── New-rule branch (useNewRule path) ─────────────────────────────────────
  test("normalizeImap: email_received with userSentThreads including thread → active", () => {
    // userSentThreads opts into the new rule; the thread is in the set,
    // so userHasRepliedInThread=true → active=true even though sender is not user.
    const event = gmailIngestor.normalizeImap(
      {
        envelope: {
          date: "2026-01-01T10:00:00Z",
          messageId: "<msg-imap-new-rule@x>",
          from: [{ address: "friend@example.com" }],
          to: [{ address: USER_EMAIL }],
        },
        threadId: "t-imap-1",
      },
      { userEmails: [USER_EMAIL], userSentThreads: new Set(["t-imap-1"]) },
    );
    expect(event).not.toBeNull();
    expect(event!.type).toBe("email_received");
    expect(event!.active).toBe(true);
  });
});
