import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";

import { openDb, setLastPollTs } from "../../../src/db";
import type { EngramConfig } from "../../../src/config";
import {
  detectClaude,
  detectCodex,
  detectOpenclaw,
  detectGmail,
  detectCalendar,
  detectGit,
  detectors,
} from "../../../src/cli/commands/connect/detectors";

function baseConfig(): EngramConfig {
  return {
    user: { timezone: "UTC" },
    model: "qwen3:8b",
    ollama_host: "http://127.0.0.1:11434",
    sources: {},
  };
}

describe("shared source detectors", () => {
  let fakeHome: string;
  let db: Database;
  let origGmailCreds: string | undefined;
  let origCalCreds: string | undefined;
  let origPath: string | undefined;

  beforeEach(() => {
    fakeHome = join(tmpdir(), `engram-detectors-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(fakeHome, { recursive: true });
    db = openDb(":memory:");
    origGmailCreds = process.env.ENGRAM_GMAIL_CREDS;
    origCalCreds = process.env.ENGRAM_CALENDAR_CREDS;
    origPath = process.env.PATH;
    // Isolate gmail/calendar creds lookup to fakeHome.
    process.env.ENGRAM_GMAIL_CREDS = join(fakeHome, ".engram", "gmail.creds.json");
    process.env.ENGRAM_CALENDAR_CREDS = join(fakeHome, ".engram", "calendar.creds.json");
  });

  afterEach(() => {
    db.close();
    rmSync(fakeHome, { recursive: true, force: true });
    if (origGmailCreds === undefined) delete process.env.ENGRAM_GMAIL_CREDS;
    else process.env.ENGRAM_GMAIL_CREDS = origGmailCreds;
    if (origCalCreds === undefined) delete process.env.ENGRAM_CALENDAR_CREDS;
    else process.env.ENGRAM_CALENDAR_CREDS = origCalCreds;
    if (origPath !== undefined) process.env.PATH = origPath;
  });

  describe("detectClaude", () => {
    it("reports installed=false when ~/.claude is absent", () => {
      const s = detectClaude(fakeHome, db, baseConfig());
      expect(s.installed).toBe(false);
      expect(s.configured).toBe(false);
      expect(s.auth).toBe("n/a");
      expect(s.last_poll_ts).toBe(null);
      expect(s.last_poll_iso).toBe(null);
      expect(s.fresh).toBe(false);
    });

    it("reports installed=true when ~/.claude exists", () => {
      mkdirSync(join(fakeHome, ".claude"));
      const s = detectClaude(fakeHome, db, baseConfig());
      expect(s.installed).toBe(true);
    });

    it("path alone does NOT make configured=true; only connected:true does", () => {
      const cfg = baseConfig();
      cfg.sources.claude = { path: "/tmp/proj" };
      expect(detectClaude(fakeHome, db, cfg).configured).toBe(false);

      cfg.sources.claude = { path: "/tmp/proj", connected: true };
      expect(detectClaude(fakeHome, db, cfg).configured).toBe(true);

      cfg.sources.claude = { path: "/tmp/proj", connected: false };
      expect(detectClaude(fakeHome, db, cfg).configured).toBe(false);
    });

    it("reports fresh=true when last_poll_ts is within 10 min", () => {
      const now = Math.floor(Date.now() / 1000);
      setLastPollTs(db, "claude", now - 60); // 1 min ago
      const s = detectClaude(fakeHome, db, baseConfig());
      expect(s.last_poll_ts).toBe(now - 60);
      expect(s.last_poll_iso).toBeTruthy();
      expect(s.fresh).toBe(true);
    });

    it("reports fresh=false when last_poll_ts is stale (>10 min)", () => {
      const now = Math.floor(Date.now() / 1000);
      setLastPollTs(db, "claude", now - 3600);
      const s = detectClaude(fakeHome, db, baseConfig());
      expect(s.fresh).toBe(false);
    });
  });

  describe("detectCodex", () => {
    it("reports installed=false when ~/.codex is absent", () => {
      const s = detectCodex(fakeHome, db, baseConfig());
      expect(s.installed).toBe(false);
      expect(s.configured).toBe(false);
      expect(s.auth).toBe("n/a");
    });

    it("installed gates on dir; configured gates on connected:true", () => {
      mkdirSync(join(fakeHome, ".codex"));
      const cfg = baseConfig();
      cfg.sources.codex = { path: join(fakeHome, ".codex") };
      const sPathOnly = detectCodex(fakeHome, db, cfg);
      expect(sPathOnly.installed).toBe(true);
      expect(sPathOnly.configured).toBe(false); // path alone no longer suffices

      cfg.sources.codex = { path: join(fakeHome, ".codex"), connected: true };
      const sConnected = detectCodex(fakeHome, db, cfg);
      expect(sConnected.configured).toBe(true);
    });
  });

  describe("detectOpenclaw", () => {
    it("requires BOTH ~/.openclaw AND openclaw on PATH", () => {
      // Only dir, no binary
      mkdirSync(join(fakeHome, ".openclaw"));
      process.env.PATH = ""; // no binaries reachable
      const s1 = detectOpenclaw(fakeHome, db, baseConfig());
      expect(s1.installed).toBe(false);

      // Add a fake openclaw binary to PATH
      const binDir = join(fakeHome, "bin");
      mkdirSync(binDir);
      writeFileSync(join(binDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      process.env.PATH = binDir;
      const s2 = detectOpenclaw(fakeHome, db, baseConfig());
      expect(s2.installed).toBe(true);
    });

    it("configured follows connected flag, not path presence", () => {
      const cfg = baseConfig();
      cfg.sources.openclaw = { path: "/x/.openclaw/agents" };
      expect(detectOpenclaw(fakeHome, db, cfg).configured).toBe(false);

      cfg.sources.openclaw = { path: "/x/.openclaw/agents", connected: true };
      expect(detectOpenclaw(fakeHome, db, cfg).configured).toBe(true);
    });
  });

  describe("detectGmail", () => {
    it("installed=true always; auth tracks creds file", () => {
      const s1 = detectGmail(fakeHome, db, baseConfig());
      expect(s1.installed).toBe(true);
      expect(s1.auth).toBe(false);
      expect(s1.configured).toBe(false);

      mkdirSync(join(fakeHome, ".engram"), { recursive: true });
      writeFileSync(join(fakeHome, ".engram", "gmail.creds.json"), "{}");
      // Creds present but connected flag absent → still not configured.
      const s2 = detectGmail(fakeHome, db, baseConfig());
      expect(s2.auth).toBe(true);
      expect(s2.configured).toBe(false);
    });

    it("configured requires BOTH connected:true AND creds present", () => {
      const cfg = baseConfig();
      cfg.sources.gmail = { connected: true };
      // connected but no creds file
      expect(detectGmail(fakeHome, db, cfg).configured).toBe(false);

      mkdirSync(join(fakeHome, ".engram"), { recursive: true });
      writeFileSync(join(fakeHome, ".engram", "gmail.creds.json"), "{}");
      expect(detectGmail(fakeHome, db, cfg).configured).toBe(true);

      cfg.sources.gmail = { connected: false };
      expect(detectGmail(fakeHome, db, cfg).configured).toBe(false);
    });
  });

  describe("detectCalendar", () => {
    it("installed=true always; auth tracks creds file", () => {
      const s1 = detectCalendar(fakeHome, db, baseConfig());
      expect(s1.installed).toBe(true);
      expect(s1.auth).toBe(false);
      expect(s1.configured).toBe(false);

      mkdirSync(join(fakeHome, ".engram"), { recursive: true });
      writeFileSync(join(fakeHome, ".engram", "calendar.creds.json"), "{}");
      // Creds present but connected flag absent → still not configured.
      const s2 = detectCalendar(fakeHome, db, baseConfig());
      expect(s2.auth).toBe(true);
      expect(s2.configured).toBe(false);
    });

    it("configured requires BOTH connected:true AND creds present", () => {
      const cfg = baseConfig();
      cfg.sources.calendar = { connected: true };
      expect(detectCalendar(fakeHome, db, cfg).configured).toBe(false);

      mkdirSync(join(fakeHome, ".engram"), { recursive: true });
      writeFileSync(join(fakeHome, ".engram", "calendar.creds.json"), "{}");
      expect(detectCalendar(fakeHome, db, cfg).configured).toBe(true);

      cfg.sources.calendar = { connected: false };
      expect(detectCalendar(fakeHome, db, cfg).configured).toBe(false);
    });
  });

  describe("detectGit", () => {
    it("installed=true; configured follows connected flag, not roots presence", () => {
      const s1 = detectGit(fakeHome, db, baseConfig());
      expect(s1.installed).toBe(true);
      expect(s1.configured).toBe(false);
      expect(s1.auth).toBe("n/a");

      const cfg = baseConfig();
      cfg.sources.git = { roots: ["/home/u/projects"] };
      // Roots set but connected flag absent → not configured.
      expect(detectGit(fakeHome, db, cfg).configured).toBe(false);

      cfg.sources.git = { roots: ["/home/u/projects"], connected: true };
      expect(detectGit(fakeHome, db, cfg).configured).toBe(true);

      cfg.sources.git = { roots: [], connected: true };
      // connected:true alone is enough; roots is for adapters, not detector.
      expect(detectGit(fakeHome, db, cfg).configured).toBe(true);

      cfg.sources.git = { roots: ["/home/u/projects"], connected: false };
      expect(detectGit(fakeHome, db, cfg).configured).toBe(false);
    });
  });

  describe("detectors registry", () => {
    it("exports one function per source", () => {
      expect(Object.keys(detectors).sort()).toEqual(
        ["calendar", "claude", "codex", "git", "gmail", "openclaw"].sort(),
      );
      for (const fn of Object.values(detectors)) {
        expect(typeof fn).toBe("function");
      }
    });

    it("all detectors return the uniform SourceStatus shape", () => {
      for (const [name, fn] of Object.entries(detectors)) {
        const s = fn(fakeHome, db, baseConfig());
        expect(typeof s.installed).toBe("boolean");
        expect(typeof s.configured).toBe("boolean");
        expect(s.auth === true || s.auth === false || s.auth === "n/a").toBe(true);
        expect(s.last_poll_ts === null || typeof s.last_poll_ts === "number").toBe(true);
        expect(s.last_poll_iso === null || typeof s.last_poll_iso === "string").toBe(true);
        expect(typeof s.fresh).toBe("boolean");
        // Lint: name is used by the iteration
        expect(typeof name).toBe("string");
      }
    });
  });
});
