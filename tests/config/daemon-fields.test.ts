import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { EngramConfig } from "../../src/config";
import { getDaemonConfig, loadConfig, resetConfigCache } from "../../src/config";

describe("daemon + calendar config fields", () => {
  beforeEach(() => resetConfigCache());
  afterEach(() => resetConfigCache());

  it("type-checks: EngramConfig with daemon.poll_interval_sec is valid", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      daemon: { poll_interval_sec: 120 },
      sources: {},
    };
    expect(cfg.daemon?.poll_interval_sec).toBe(120);
  });

  it("type-checks: EngramConfig with sources.calendar.ical_url is valid", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: { calendar: { ical_url: "https://calendar.example.com/feed.ics" } },
    };
    expect(cfg.sources.calendar?.ical_url).toBe("https://calendar.example.com/feed.ics");
  });

  it("getDaemonConfig returns defaults when daemon is absent", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    };
    const daemon = getDaemonConfig(cfg);
    expect(daemon.poll_interval_sec).toBe(300);
    expect(daemon.catchup_days).toBe(30);
  });

  it("getDaemonConfig uses provided values when set", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      daemon: { poll_interval_sec: 60, catchup_days: 7 },
      sources: {},
    };
    const daemon = getDaemonConfig(cfg);
    expect(daemon.poll_interval_sec).toBe(60);
    expect(daemon.catchup_days).toBe(7);
  });

  it("existing sources (claude, git) still work — no regression", () => {
    const cfg: EngramConfig = {
      user: { primary: { email: "test@example.com" }, timezone: "America/New_York" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {
        claude: { path: "/home/user/.claude/projects" },
        git: { roots: ["/home/user/projects"] },
      },
    };
    expect(cfg.sources.claude?.path).toBe("/home/user/.claude/projects");
    expect(cfg.sources.git?.roots).toEqual(["/home/user/projects"]);
  });

  it("type-checks: EngramConfig with sources.gmail.fixture_path is valid", () => {
    const cfg: EngramConfig = {
      user: { timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: { gmail: { fixture_path: "/tmp/gmail-fixtures" } },
    };
    expect(cfg.sources.gmail?.fixture_path).toBe("/tmp/gmail-fixtures");
  });
});
