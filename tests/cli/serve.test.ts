// The real HTTP server on a free port, with a small in-memory database.

import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../src/cli/commands/serve";
import { insertEvent, openDb } from "../../src/db";

const dir = mkdtempSync(join(tmpdir(), "engram-serve-"));
mkdirSync(join(dir, "web"));
writeFileSync(join(dir, "web", "brain.html"), "<h1>monitor</h1>");
writeFileSync(join(dir, "secret.txt"), "secret");

const db = openDb(":memory:");
const { server } = startServer({ db, port: 0, webDir: join(dir, "web") });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const noteCount = () =>
  (db.query("SELECT COUNT(*) AS n FROM raw_events WHERE type LIKE 'note_%'").get() as { n: number }).n;
const note = { type: "decision", text: "x" };

describe("engram serve", () => {
  it("does not write on GET, because a link in an email can open that address", async () => {
    const before = noteCount();
    const res = await fetch(`${base}/api/note?type=decision&text=planted`, { headers: { "Sec-Fetch-Site": "none" } });
    expect(res.status).toBe(405);
    expect(noteCount()).toBe(before);
  });

  it("does not write on a POST that is not JSON, which a plain form can send", async () => {
    const before = noteCount();
    const res = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(note),
    });
    expect(res.status).toBe(405);
    expect(noteCount()).toBe(before);
  });

  it("writes on a JSON POST and still answers reads on GET", async () => {
    const before = noteCount();
    const res = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(note),
    });
    expect(res.status).toBe(200);
    expect(noteCount()).toBe(before + 1);
    expect((await fetch(`${base}/api/stats`)).status).toBe(200);
  });

  it("rejects another site on every data route", async () => {
    for (const path of ["/api/stats", "/api/briefing", "/api/tree", "/events"]) {
      const res = await fetch(base + path, { headers: { Origin: "https://evil.example" } });
      expect(res.status).toBe(403);
    }
  });

  it("serves the page, forbids foreign frames, and stays in the web folder", async () => {
    const page = await fetch(base);
    expect(await page.text()).toBe("<h1>monitor</h1>");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    for (const path of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/../secret.txt", "/..%5csecret.txt"]) {
      expect(await (await fetch(base + path)).text()).not.toBe("secret");
    }
  });

  it("shows only the events of the requested atom, not those of a parallel conversation", async () => {
    const event = (ts: number, sha: string) =>
      insertEvent(db, { ts, source: "git", type: "commit_pushed", payload: { sha, repo: "r", message: sha }, subjects: [] }, { cascade: false }).id;
    const start = 1_780_000_000;
    const mine = [event(start, "mine-1"), event(start + 60, "mine-2")];
    event(start + 30, "parallel");
    db.query(
      `INSERT INTO legos (coord, grain, state, start_ts, end_ts, stats, subjects, timeline, content, summary, updated_ts)
       VALUES ('T-parallel', 'atom', 'done', ?, ?, ?, '[]', '', 'text', 'text', ?)`,
    ).run(start, start + 60, JSON.stringify({ event_ids: mine }), start);

    const res = await fetch(`${base}/api/tree?coord=T-parallel`);
    const { tree } = (await res.json()) as { tree: { events: { id: number }[]; rawChars: number } };
    expect(tree.events.map((e) => e.id)).toEqual(mine);
    const { n } = db.query("SELECT SUM(LENGTH(payload)) AS n FROM raw_events WHERE id IN (?, ?)").get(...mine) as { n: number };
    expect(tree.rawChars).toBe(n);
  });

  it("stops the heartbeat timer when an /events client leaves", async () => {
    const started: unknown[] = [];
    const stopped: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = realSet(...args);
      started.push(timer);
      return timer;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
      stopped.push(timer);
      realClear(timer);
    }) as typeof clearInterval;
    try {
      const client = new AbortController();
      const res = await fetch(`${base}/events`, { signal: client.signal });
      await res.body!.getReader().read();
      expect(started).toHaveLength(1);
      client.abort();
      for (let i = 0; i < 100 && stopped.length === 0; i++) await Bun.sleep(10);
      expect(stopped).toEqual(started);
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
      for (const timer of started) realClear(timer as Timer);
    }
  });

  it("refuses to listen on the network", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.5"]) {
      expect(() => startServer({ db, port: 0, host })).toThrow("refusing to listen");
    }
  });
});
