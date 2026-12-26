import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Database } from "bun:sqlite";

import { loadConfig, resetConfigCache } from "../../config";
import { openDb, defaultDbPath } from "../../db";
import {
  detectors,
  type SourceName,
  type SourceStatus,
} from "./connect/detectors";
import { connectorMap } from "../../connectors";

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  uptime_sec?: number;
}

export interface DoctorData {
  daemon: DaemonStatus;
  sources: Record<SourceName, SourceStatus>;
}

export interface DoctorOpts {
  json?: boolean;
  /** Override lockfile path (for testing). */
  _lockPath?: string;
  /** Override db path (for testing). */
  _dbPath?: string;
  /** Override home dir (for testing). */
  _home?: string;
}

function defaultLockfilePath(): string {
  return process.env.ENGRAM_LOCKFILE ?? join(homedir(), ".engram", "daemon.lock");
}

function getDaemonStatus(lockPath: string): DaemonStatus {
  if (!existsSync(lockPath)) return { running: false };
  const raw = readFileSync(lockPath, "utf8").trim();
  const pid = parseInt(raw, 10);
  if (Number.isNaN(pid)) return { running: false };
  try {
    process.kill(pid, 0);
  } catch {
    return { running: false };
  }
  // PID is alive — compute uptime from file mtime as fallback.
  let uptime_sec: number | undefined;
  try {
    const mtime = statSync(lockPath).mtimeMs;
    uptime_sec = Math.floor((Date.now() - mtime) / 1000);
  } catch {
    // ignore
  }
  return { running: true, pid, uptime_sec };
}

function fmtUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m uptime`;
  return `${m}m uptime`;
}

function fmtLastPoll(ts: number | null): string | null {
  if (ts === null) return null;
  const ageSec = Math.floor(Date.now() / 1000) - ts;
  if (ageSec < 60) return `${ageSec}s ago`;
  const ageMin = Math.floor(ageSec / 60);
  if (ageMin < 60) return `${ageMin}m ago`;
  const ageH = Math.floor(ageMin / 60);
  return `${ageH}h ago`;
}

function renderPretty(daemon: DaemonStatus, sources: Record<SourceName, SourceStatus>): string {
  const lines: string[] = [""];

  if (daemon.running) {
    const uptimeStr = daemon.uptime_sec !== undefined ? `, ${fmtUptime(daemon.uptime_sec)}` : "";
    lines.push(`daemon: ✓ running (pid ${daemon.pid}${uptimeStr})`);
  } else {
    lines.push("daemon: ✗ stopped");
  }

  lines.push("");

  const ORDER: SourceName[] = ["claude", "codex", "openclaw", "git", "gmail", "calendar"];
  const maxLen = Math.max(...ORDER.map((n) => n.length));

  for (const name of ORDER) {
    const s = sources[name];
    if (!s) continue;

    const parts: string[] = [];
    let icon: string;

    if (!s.installed) {
      icon = "✗";
      parts.push("not installed");
    } else if (!s.configured) {
      const isAuthSource = connectorMap[name]?.auth !== undefined;
      if (isAuthSource) {
        icon = "✗";
        parts.push(`auth missing — run \`engram auth ${name}\``);
      } else {
        icon = "⏳";
        parts.push(`not yet connected — run \`engram connect ${name}\``);
      }
    } else if (s.auth === false) {
      icon = "✗";
      const authCmd = connectorMap[name]?.auth !== undefined ? name : null;
      parts.push(`auth missing${authCmd ? ` — run \`engram auth ${authCmd}\`` : ""}`);
    } else {
      icon = "✓";
      parts.push("installed · configured");
      const pollStr = fmtLastPoll(s.last_poll_ts);
      if (pollStr) parts.push(`last poll ${pollStr}`);
    }

    const label = name.padEnd(maxLen);
    lines.push(`${label}   ${icon} ${parts.join(" · ")}`);
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Pure data variant of runDoctor. Returns DoctorData or throws on failure.
 * Does NOT write to stdout/stderr. Used by renderSystem to compose the panel.
 */
export function getDoctorData(opts: DoctorOpts = {}): DoctorData {
  const lockPath = opts._lockPath ?? defaultLockfilePath();
  const home = opts._home ?? homedir();

  resetConfigCache();
  const cfg = loadConfig();
  const db: Database = openDb(opts._dbPath ?? defaultDbPath());
  const daemon = getDaemonStatus(lockPath);

  const sources = {} as Record<SourceName, SourceStatus>;
  for (const [name, detect] of Object.entries(detectors) as [SourceName, (typeof detectors)[SourceName]][]) {
    sources[name] = detect(home, db, cfg);
  }

  const data: DoctorData = { daemon, sources };
  db.close();
  return data;
}

export function runDoctor(opts: DoctorOpts = {}): void {
  const lockPath = opts._lockPath ?? defaultLockfilePath();
  const home = opts._home ?? homedir();

  let data: DoctorData;
  try {
    resetConfigCache();
    const cfg = loadConfig();
    const db: Database = openDb(opts._dbPath ?? defaultDbPath());
    const daemon = getDaemonStatus(lockPath);

    const sources = {} as Record<SourceName, SourceStatus>;
    for (const [name, detect] of Object.entries(detectors) as [SourceName, (typeof detectors)[SourceName]][]) {
      sources[name] = detect(home, db, cfg);
    }
    data = { daemon, sources };
    db.close();
  } catch (err) {
    if (opts.json) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stdout.write(JSON.stringify({ ok: false, error: msg }, null, 2) + "\n");
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`engram doctor: error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + "\n");
  } else {
    process.stdout.write(renderPretty(data.daemon, data.sources));
  }
}
