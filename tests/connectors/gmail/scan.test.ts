import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanGmail } from "../../../src/connectors/gmail/scan";

function makeCreds(): string {
  const dir = mkdtempSync(join(tmpdir(), "scan-creds-"));
  const path = join(dir, "creds.json");
  writeFileSync(
    path,
    JSON.stringify({ user: "ethan@example.com", host: "imap.x", port: 993, app_password: "p" }),
  );
  return path;
}

interface FakeMsg {
  uid: number;
  envelope: { date: Date; subject: string; from: { address: string }[]; to: { address: string }[] };
  headers: Buffer;
}

function fakeClient(msgs: FakeMsg[]): any {
  return {
    connect: async () => {},
    logout: async () => {},
    mailboxOpen: async () => {},
    search: async () => msgs.map((m) => m.uid),
    fetch: async function* () {
      for (const m of msgs) yield m;
    },
  };
}

function rawHeaders(lines: string[]): Buffer {
  return Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
}

describe("scanGmail scoring", () => {
  test("newsletter-shaped sender scores >=50 → default_hide", async () => {
    const credsPath = makeCreds();
    const msgs: FakeMsg[] = Array.from({ length: 12 }, (_, i) => ({
      uid: i,
      envelope: {
        date: new Date(),
        subject: `Weekly digest ${i}`,
        from: [{ address: "news@substack.com" }],
        to: [{ address: "ethan@example.com" }],
      },
      headers: rawHeaders([
        "List-Unsubscribe: <mailto:u@x>",
        "List-ID: <weekly.substack.com>",
        "Precedence: bulk",
      ]),
    }));
    const report = await scanGmail({ days: 14, credsPath, imapClientFactory: () => fakeClient(msgs) });
    expect(report.senders).toHaveLength(1);
    const row = report.senders[0]!;
    expect(row.sender).toBe("news@substack.com");
    expect(row.score).toBeGreaterThanOrEqual(50);
    expect(row.default_hide).toBe(true);
    expect(row.has_list_unsubscribe).toBe(1);
    expect(row.list_ids).toContain("<weekly.substack.com>");
  });

  test("human sender (no headers, user replied) — score<50", async () => {
    const credsPath = makeCreds();
    const inbound: FakeMsg = {
      uid: 1,
      envelope: {
        date: new Date(),
        subject: "lunch?",
        from: [{ address: "amir@friend.com" }],
        to: [{ address: "ethan@example.com" }],
      },
      headers: rawHeaders([]),
    };
    const outbound: FakeMsg = {
      uid: 2,
      envelope: {
        date: new Date(),
        subject: "re: lunch?",
        from: [{ address: "ethan@example.com" }],
        to: [{ address: "amir@friend.com" }],
      },
      headers: rawHeaders([]),
    };
    const report = await scanGmail({
      days: 14,
      credsPath,
      imapClientFactory: () => fakeClient([inbound, outbound]),
    });
    const human = report.senders.find((s) => s.sender === "amir@friend.com");
    expect(human).toBeDefined();
    expect(human!.user_replied).toBe(true);
    expect(human!.default_hide).toBe(false);
    expect(human!.score).toBeLessThan(50);
  });

  test("low-volume cold inbound human — score<20 → not surfaced", async () => {
    const credsPath = makeCreds();
    const msgs: FakeMsg[] = [
      {
        uid: 1,
        envelope: {
          date: new Date(),
          subject: "intro",
          from: [{ address: "stranger@x.com" }],
          to: [{ address: "ethan@example.com" }],
        },
        headers: rawHeaders([]),
      },
    ];
    const report = await scanGmail({ days: 14, credsPath, imapClientFactory: () => fakeClient(msgs) });
    const row = report.senders[0]!;
    expect(row.count).toBe(1);
    expect(row.score).toBeLessThan(20); // gate fix: +5 only when count>=5
  });

  test("empty inbox → empty senders list", async () => {
    const credsPath = makeCreds();
    const report = await scanGmail({ days: 14, credsPath, imapClientFactory: () => fakeClient([]) });
    expect(report.senders).toEqual([]);
    expect(report.total_messages).toBe(0);
  });
});
