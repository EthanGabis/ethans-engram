#!/usr/bin/env bun
// OpenClaw adapter. Walks ~/.openclaw/agents/*/sessions/*.jsonl (or
// $ENGRAM_OPENCLAW_PATH), normalizes each transcript via the OpenClaw
// ingestor, and emits the resulting Event objects as JSONL to stdout.
//
// Usage:
//   bun scripts/adapters/openclaw.ts                               # all sessions
//   bun scripts/adapters/openclaw.ts --since-ts 1777000000         # only events >= unix ts
//   bun scripts/adapters/openclaw.ts --until-ts 1777999999         # only events <= unix ts
//   bun scripts/adapters/openclaw.ts | engram ingest

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  parseSessionFile,
  normalize,
  type OpenClawSessionMeta,
} from "./normalize";
import { loadConfig } from "../../config";

function parseUnixTs(flag: string): number {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return -1;
  const val = process.argv[idx + 1];
  const n = Number(val);
  if (!val || !Number.isFinite(n) || n < 0) {
    process.stderr.write(`openclaw adapter: invalid value for ${flag}: ${val}\n`);
    process.exit(1);
  }
  return n;
}

const sinceTs = parseUnixTs("--since-ts");
const untilTs = parseUnixTs("--until-ts");

const sinceS = sinceTs === -1 ? 0 : sinceTs;
const untilS = untilTs === -1 ? Math.floor(Date.now() / 1000) : untilTs;

// Resolve root directory. Precedence:
//   ENGRAM_OPENCLAW_PATH env > cfg.sources.openclaw.path > ~/.openclaw/agents default.
const cfg = loadConfig();
const userActor = cfg.user_actor ?? "user";
const envPath = process.env.ENGRAM_OPENCLAW_PATH;
const configPath = cfg.sources.openclaw?.path;
// Expand leading ~/ for paths typed manually into config.json.
function expandHome(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}
const rootDir = envPath
  ? expandHome(envPath)
  : configPath
  ? expandHome(configPath)
  : join(homedir(), ".openclaw", "agents");

// Graceful missing-directory handling: not an error, just no data.
if (!existsSync(rootDir)) {
  console.error(`openclaw adapter: no directory at ${rootDir}`);
  process.exit(0);
}

let agentDirs: string[] = [];
try {
  agentDirs = readdirSync(rootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
} catch {
  console.error(`openclaw adapter: could not read ${rootDir}`);
  process.exit(0);
}

if (agentDirs.length === 0) {
  console.error(`openclaw adapter: empty agents tree at ${rootDir}, emitted 0 events`);
  process.exit(0);
}

/**
 * Load sessions.json for an agent, indexed by sessionId.
 * Defensive: on missing/malformed file returns empty map and logs one line.
 */
function loadSessionMeta(agentDir: string): Map<string, OpenClawSessionMeta> {
  const map = new Map<string, OpenClawSessionMeta>();
  const metaPath = join(agentDir, "sessions", "sessions.json");
  if (!existsSync(metaPath)) {
    process.stderr.write(
      `openclaw adapter: sessions.json missing at ${metaPath} — emitting without metadata\n`,
    );
    return map;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(metaPath, "utf-8"));
  } catch {
    process.stderr.write(
      `openclaw adapter: malformed sessions.json at ${metaPath} — emitting without metadata\n`,
    );
    return map;
  }
  if (!parsed || typeof parsed !== "object") return map;
  for (const value of Object.values(parsed)) {
    if (!value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const sid = typeof v.sessionId === "string" ? v.sessionId : null;
    if (!sid) continue;
    const origin = (v.origin as Record<string, unknown> | undefined) ?? {};
    const provider =
      (typeof origin.provider === "string" ? origin.provider : null) ??
      (typeof v.lastChannel === "string" ? v.lastChannel : null) ??
      undefined;
    const chatType =
      (typeof v.chatType === "string" ? v.chatType : null) ??
      (typeof origin.chatType === "string" ? origin.chatType : null) ??
      undefined;
    // Room/group id is encoded in the sessions.json key for non-direct chats.
    // The key pattern is "agent:<agent>:<provider>:<chatType>:<roomId>".
    // We don't have the key here, so we leave room parsing to the caller — see below.
    const meta: OpenClawSessionMeta = {};
    if (provider) meta.provider = provider;
    if (chatType) meta.chatType = chatType;
    map.set(sid, meta);
  }
  // Second pass: map the key-encoded room id onto each sessionId.
  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const sid = typeof v.sessionId === "string" ? v.sessionId : null;
    if (!sid) continue;
    const meta = map.get(sid);
    if (!meta) continue;
    // key shape: agent:<agent>:<provider>:<chatType>:<roomId>
    const parts = key.split(":");
    if (parts.length >= 5 && meta.chatType && ["group", "room", "channel"].includes(meta.chatType)) {
      meta.room = parts.slice(4).join(":");
    }
  }
  return map;
}

let count = 0;

for (const agentId of agentDirs) {
  const agentDir = join(rootDir, agentId);
  const sessionsDir = join(agentDir, "sessions");
  if (!existsSync(sessionsDir)) continue;
  const metaBySessionId = loadSessionMeta(agentDir);

  let files: string[];
  try {
    files = readdirSync(sessionsDir).filter(
      (f) => f.endsWith(".jsonl") && !f.includes(".deleted."),
    );
  } catch {
    continue;
  }

  for (const f of files) {
    const path = join(sessionsDir, f);
    const parsed = parseSessionFile(path);
    // Resolve sessionId: header row wins, else derive from filename (strip .jsonl
    // and any "-topic-xxx" suffix).
    let sessionId = parsed.sessionId;
    if (!sessionId) {
      const base = f.replace(/\.jsonl$/, "");
      const cleaned = base.replace(/-topic-\d+$/, "");
      sessionId = cleaned;
    }
    const meta = metaBySessionId.get(sessionId);
    const events = normalize(parsed.entries, {
      sessionId,
      agentId,
      userActor,
      sessionMeta: meta,
      sourcePath: path,
    });
    for (const e of events) {
      if (e.ts < sinceS || e.ts > untilS) continue;
      console.log(JSON.stringify(e));
      count++;
    }
  }
}

console.error(`openclaw adapter: emitted ${count} events`);
