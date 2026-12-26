// scanGmailFromDb — engram's gmail spam-scorer run on STORED raw_events
// (the re-narration data) instead of the live IMAP inbox. Pure DB read.

import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { scanGmailFromDb } from "../../src/connectors/gmail/scan";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE raw_events (id INTEGER PRIMARY KEY, ts INTEGER, source TEXT, type TEXT, payload TEXT)");
  return db;
}
function recv(db: Database, ts: number, p: Record<string, unknown>) {
  db.run("INSERT INTO raw_events (ts, source, type, payload) VALUES (?, 'gmail', 'email_received', ?)", [ts, JSON.stringify(p)]);
}
function sent(db: Database, ts: number, p: Record<string, unknown>) {
  db.run("INSERT INTO raw_events (ts, source, type, payload) VALUES (?, 'gmail', 'email_sent', ?)", [ts, JSON.stringify(p)]);
}

describe("scanGmailFromDb", () => {
  test("List-Unsubscribe bulk sender → high score, default_hide", () => {
    const db = makeDb();
    for (let i = 0; i < 6; i++) recv(db, 1000 + i, { sender: "noreply@news.example.com", subject: "promo " + i, list_unsubscribe: "<https://x/unsub>", precedence: "bulk" });
    const rep = scanGmailFromDb(db, { userEmails: ["ethan@example.com"] });
    const s = rep.senders.find((x) => x.sender === "noreply@news.example.com")!;
    expect(s.score).toBeGreaterThanOrEqual(50);
    expect(s.default_hide).toBe(true);
    expect(s.count).toBe(6);
  });

  test("a real person you replied to → score penalized, not hidden", () => {
    const db = makeDb();
    for (let i = 0; i < 6; i++) recv(db, 2000 + i, { sender: "colleague@work.com", subject: "re: project" });
    sent(db, 2100, { sender: "ethan@example.com", to: ["colleague@work.com"] });
    const rep = scanGmailFromDb(db, { userEmails: ["ethan@example.com"] });
    const s = rep.senders.find((x) => x.sender === "colleague@work.com")!;
    expect(s.user_replied).toBe(true);
    expect(s.default_hide).toBe(false);
  });

  test("your own outbound is not scored as a sender", () => {
    const db = makeDb();
    sent(db, 3000, { sender: "ethan@example.com", to: ["someone@x.com"] });
    const rep = scanGmailFromDb(db, { userEmails: ["ethan@example.com"] });
    expect(rep.senders.find((x) => x.sender === "ethan@example.com")).toBeUndefined();
  });

  test("high-volume no-reply WITHOUT List-Unsubscribe scores low (the statuspage gap — surfaced, not auto-hidden)", () => {
    const db = makeDb();
    for (let i = 0; i < 50; i++) recv(db, 4000 + i, { sender: "noreply@statuspage.io", subject: "Incident " + i });
    const rep = scanGmailFromDb(db, { userEmails: ["ethan@example.com"] });
    const s = rep.senders.find((x) => x.sender === "noreply@statuspage.io")!;
    expect(s.default_hide).toBe(false); // documents the gap → why the human-verify step matters
    expect(s.score).toBeLessThan(50);
    expect(s.score).toBeGreaterThanOrEqual(20); // still surfaces as borderline
  });

  test("since bound excludes older emails", () => {
    const db = makeDb();
    recv(db, 1000, { sender: "old@x.com", subject: "old" });
    recv(db, 9000, { sender: "new@x.com", subject: "new" });
    const rep = scanGmailFromDb(db, { since: 5000, userEmails: [] });
    expect(rep.senders.find((x) => x.sender === "old@x.com")).toBeUndefined();
    expect(rep.senders.find((x) => x.sender === "new@x.com")).toBeDefined();
  });
});
