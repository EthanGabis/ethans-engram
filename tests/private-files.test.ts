// Other local accounts must not be able to read the memory or the credentials.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { runAuthCalendar } from "../src/connectors/calendar/auth";

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "engram-private-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("file permissions", () => {
  it("creates the folder, the database and its side files for this user only", () => {
    const path = join(dir, ".engram", "engram.db");
    const db = openDb(path);
    expect(mode(join(dir, ".engram"))).toBe("700");
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(path + suffix)) expect(mode(path + suffix)).toBe("600");
    }
    db.close();
  });

  it("repairs an install from an earlier version", () => {
    mkdirSync(join(dir, ".engram"), { mode: 0o755 });
    const path = join(dir, ".engram", "engram.db");
    writeFileSync(path, "");
    chmodSync(path, 0o644);
    openDb(path).close();
    expect(mode(join(dir, ".engram"))).toBe("700");
    expect(mode(path)).toBe("600");
  });

  it("does not change a folder that is not ~/.engram", () => {
    chmodSync(dir, 0o755);
    openDb(join(dir, "other.db")).close();
    expect(mode(dir)).toBe("755");
  });

  it("replaces a readable credentials file with a private one", async () => {
    const path = join(dir, "calendar.creds.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o644);
    const saved = process.env.ENGRAM_CALENDAR_CREDS;
    process.env.ENGRAM_CALENDAR_CREDS = path;
    try {
      const answers = ["y", "https://calendar.example/secret.ics"];
      const ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260101T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
      const result = await runAuthCalendar({
        promptFn: async () => answers.shift()!,
        fetchFn: async () => new Response(ics),
      });
      expect(result.ok).toBe(true);
      expect(mode(path)).toBe("600");
    } finally {
      if (saved === undefined) delete process.env.ENGRAM_CALENDAR_CREDS;
      else process.env.ENGRAM_CALENDAR_CREDS = saved;
    }
  });
});
