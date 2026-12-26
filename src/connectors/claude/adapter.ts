#!/usr/bin/env bun
// Claude adapter. Walks ~/.claude/projects/*.jsonl (or config.sources.claude.path),
// normalizes each transcript via the Claude ingestor, and emits the resulting
// Event objects as JSONL to stdout.
//
// Usage:
//   bun scripts/adapters/claude.ts                               # all jsonl files
//   bun scripts/adapters/claude.ts --since-ts 1777000000        # only events >= unix ts
//   bun scripts/adapters/claude.ts --until-ts 1777999999        # only events <= unix ts
//   bun scripts/adapters/claude.ts | engram ingest

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { claudeIngestor } from "./normalize";
import { computeCanonicalUuids } from "./canonical";
import { loadConfig } from "../../config";

function parseUnixTs(flag: string): number {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return -1;
  const val = process.argv[idx + 1];
  const n = Number(val);
  if (!val || !Number.isFinite(n) || n < 0) {
    process.stderr.write(`claude adapter: invalid value for ${flag}: ${val}\n`);
    process.exit(1);
  }
  return n;
}

const sinceTs = parseUnixTs("--since-ts");
const untilTs = parseUnixTs("--until-ts");

const sinceS = sinceTs === -1 ? 0 : sinceTs;
const untilS = untilTs === -1 ? Math.floor(Date.now() / 1000) : untilTs;

const cfg = loadConfig();
const rootDir = cfg.sources.claude?.path ?? "";
const userActor = cfg.user_actor ?? "user";

if (!existsSync(rootDir)) {
  console.error(`claude adapter: no directory at ${rootDir}`);
  process.exit(0); // not an error — just no data
}

let count = 0;
const projects = readdirSync(rootDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

for (const project of projects) {
  const dir = join(rootDir, project);
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  for (const f of files) {
    const path = join(dir, f);
    const st = statSync(path);
    // Skip files whose mtime is entirely outside the window (coarse filter)
    if (sinceS > 0 && st.mtimeMs < sinceS * 1000) continue;
    const raw = readFileSync(path, "utf-8");
    // Escape-edit fix (2026-06-10): compute the transcript's live branch.
    // Canonical lines become events; abandoned-branch (edited-away) lines are
    // skipped by normalize AND reported downstream so already-ingested copies
    // get tombstoned (the daemon handles the `_meta:"superseded"` line).
    const { canonical, dead } = computeCanonicalUuids(raw);
    const events = claudeIngestor.normalize(raw, {
      sourcePath: path,
      userActor,
      canonicalUuids: canonical,
    });
    for (const e of events) {
      if (e.ts < sinceS || e.ts > untilS) continue;
      console.log(JSON.stringify(e));
      count++;
    }
    if (dead.size > 0) {
      // claude natural_id IS the transcript line uuid (db naturalKey), so the
      // daemon can tombstone by uuid directly. Emitted regardless of the
      // since/until event window — superseding old rows is correct any time.
      console.log(JSON.stringify({ _meta: "superseded", source: "claude", uuids: [...dead] }));
    }
  }
}

console.error(`claude adapter: emitted ${count} events`);
