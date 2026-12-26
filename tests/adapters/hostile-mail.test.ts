// One hostile email must not stop the Gmail import. With mailparser 3.9 the "links" case
// did not finish in one minute.

import { describe, expect, it } from "bun:test";
import { simpleParser } from "mailparser";

const mail = (type: string, body: string) =>
  `From: a@b.example\r\nSubject: s\r\nContent-Type: text/${type}\r\n\r\n${body}`;

describe("hostile email bodies parse in bounded time", () => {
  const bodies: Array<[string, string, string]> = [
    ["links", "plain", "http://a.".repeat(100_000)],
    ["mailto", "plain", "mailto:".repeat(100_000)],
    ["deeply nested HTML", "html", "<div>".repeat(200_000) + "x"],
  ];
  for (const [name, type, body] of bodies) {
    it(name, async () => {
      expect((await simpleParser(mail(type, body))).subject).toBe("s");
    }, 5_000);
  }
});
