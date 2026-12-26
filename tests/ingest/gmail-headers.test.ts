import { describe, expect, test } from "bun:test";
import { simpleParser } from "mailparser";
import { gmailIngestor } from "../../src/connectors/gmail/normalize";

const USER = "ethan@example.com";
const ctx = { userEmails: [USER] };

async function buildEvent(rawMime: string) {
  const parsed = await simpleParser(rawMime);
  return gmailIngestor.normalizeImap({ parsed, envelope: null, threadId: null }, ctx);
}

describe("normalizeImap captures spam-signal headers via headerLines", () => {
  test("List-Unsubscribe survives mailparser's list-key collapse", async () => {
    const mime = [
      "From: news@substack.com",
      `To: ${USER}`,
      "Subject: weekly digest",
      "Date: Thu, 15 May 2026 12:00:00 +0000",
      "Message-ID: <msg1@x>",
      "List-Unsubscribe: <mailto:unsub@x.com>, <https://x.com/u>",
      "",
      "body",
    ].join("\r\n");

    const evt = await buildEvent(mime);
    expect(evt?.payload.list_unsubscribe).toBe("<mailto:unsub@x.com>, <https://x.com/u>");
  });

  test("List-ID, Precedence, Auto-Submitted captured together", async () => {
    const mime = [
      "From: news@substack.com",
      `To: ${USER}`,
      "Subject: digest",
      "Date: Thu, 15 May 2026 12:00:00 +0000",
      "Message-ID: <msg2@x>",
      "List-ID: <weekly.substack.com>",
      "Precedence: bulk",
      "Auto-Submitted: auto-generated",
      "",
      "body",
    ].join("\r\n");

    const evt = await buildEvent(mime);
    expect(evt?.payload.list_id).toBe("<weekly.substack.com>");
    expect(evt?.payload.precedence).toBe("bulk");
    expect(evt?.payload.auto_submitted).toBe("auto-generated");
  });

  test("missing headers → null (not undefined)", async () => {
    const mime = [
      "From: alice@friend.com",
      `To: ${USER}`,
      "Subject: hi",
      "Date: Thu, 15 May 2026 12:00:00 +0000",
      "Message-ID: <msg3@x>",
      "",
      "hi",
    ].join("\r\n");

    const evt = await buildEvent(mime);
    expect(evt?.payload.list_unsubscribe).toBeNull();
    expect(evt?.payload.list_id).toBeNull();
    expect(evt?.payload.precedence).toBeNull();
    expect(evt?.payload.auto_submitted).toBeNull();
  });

  test("envelope-only fallback (parsed=null) → all headers null", () => {
    const evt = gmailIngestor.normalizeImap(
      {
        parsed: null,
        envelope: {
          date: new Date("2026-05-15T12:00:00Z"),
          messageId: "<msg@x>",
          from: [{ address: "x@y.com" }],
          to: [{ address: USER }],
          subject: "s",
        } as any,
        threadId: null,
      },
      ctx,
    );
    expect(evt?.payload.list_unsubscribe).toBeNull();
    expect(evt?.payload.list_id).toBeNull();
  });

  test("case-insensitive header lookup", async () => {
    const mime = [
      "From: x@y.com",
      `To: ${USER}`,
      "Subject: s",
      "Date: Thu, 15 May 2026 12:00:00 +0000",
      "Message-ID: <msg5@x>",
      "list-UNSUBSCRIBE: <mailto:u>",
      "",
      "b",
    ].join("\r\n");
    const evt = await buildEvent(mime);
    expect(evt?.payload.list_unsubscribe).toBe("<mailto:u>");
  });
});
