#!/usr/bin/env bun
// Git adapter. Walks config.sources.git.roots for .git repos, runs git log,
// emits commit events as JSONL to stdout.

import { readdirSync, statSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { $ } from "bun";
import { gitIngestor } from "./normalize";
import { loadConfig } from "../../config";
import { openDb, defaultDbPath } from "../../db";
import { getUserIdentity, userEmailSet } from "../../identity";

function parseUnixTs(flag: string): number {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return -1;
  const val = process.argv[idx + 1];
  const n = Number(val);
  if (!val || !Number.isFinite(n) || n < 0) {
    process.stderr.write(`git adapter: invalid value for ${flag}: ${val}\n`);
    process.exit(1);
  }
  return n;
}

const sinceTs = parseUnixTs("--since-ts");
const untilTs = parseUnixTs("--until-ts");

const sinceS = sinceTs === -1 ? 0 : sinceTs;
const untilS = untilTs === -1 ? Math.floor(Date.now() / 1000) : untilTs;

const sinceIso = new Date(sinceS * 1000).toISOString();
const untilIso = new Date(untilS * 1000).toISOString();

const cfg = loadConfig();
const roots = cfg.sources.git?.roots ?? [];

// Source the journal-keeper's emails the same way gmail/adapter.ts does:
// DB identity is canonical; config primary email is the fallback.
const _identityDb = openDb(defaultDbPath());
const _identity = getUserIdentity(_identityDb);
const userEmails = _identity
  ? Array.from(userEmailSet(_identity))
  : cfg.user?.primary?.email ? [cfg.user.primary.email] : [];
_identityDb.close();

const MAX_DEPTH = 3;
const SKIP = new Set(["node_modules", ".git", ".venv", "venv", "dist", "build", ".next", "target"]);

function findRepos(start: string, depth = 0): string[] {
  if (depth > MAX_DEPTH || !existsSync(start)) return [];
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(start);
  } catch {
    return [];
  }
  if (entries.includes(".git")) return [start];
  for (const name of entries) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const child = join(start, name);
    try {
      if (!statSync(child).isDirectory()) continue;
    } catch {
      continue;
    }
    out.push(...findRepos(child, depth + 1));
  }
  return out;
}

interface Commit {
  sha: string;
  ts: number;
  author_email: string;
  author_name: string;
  message: string;
  files_changed: number;
  insertions: number;
  deletions: number;
}

// `git log` obeys the .git/config of the repo, and a downloaded repo can carry a hostile one:
// log.showSignature runs gpg.program, and a partial clone runs a transport command.
const SAFE_GIT_ENV = { ...process.env, GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };

async function sampleRepo(repoPath: string): Promise<Commit[]> {
  const fmt = "%H%x09%at%x09%ae%x09%an%x09%s";
  const { stdout } = await $`git -C ${repoPath} log --since=${sinceIso} --until=${untilIso} --pretty=format:${fmt} --numstat --no-show-signature --no-ext-diff --no-textconv`.env(SAFE_GIT_ENV).quiet();
  const commits: Commit[] = [];
  let current: Commit | null = null;
  for (const line of stdout.toString().split("\n")) {
    if (!line.trim()) continue;
    if (line.includes("\t") && !line.match(/^\d+\t\d+\t/) && !line.match(/^-\t-\t/)) {
      if (current) commits.push(current);
      const [sha, ts, email, name, ...msgParts] = line.split("\t");
      if (!sha || !ts || !email) continue;
      current = {
        sha: sha.slice(0, 12),
        ts: parseInt(ts, 10),
        author_email: email,
        author_name: name ?? "",
        message: msgParts.join("\t"),
        files_changed: 0,
        insertions: 0,
        deletions: 0,
      };
    } else if (current) {
      const parts = line.split("\t");
      if (parts.length >= 3) {
        const ins = parseInt(parts[0]!, 10);
        const del = parseInt(parts[1]!, 10);
        current.files_changed++;
        if (Number.isFinite(ins)) current.insertions += ins;
        if (Number.isFinite(del)) current.deletions += del;
      }
    }
  }
  if (current) commits.push(current);
  return commits;
}

let total = 0;
for (const root of roots) {
  const repos = findRepos(root);
  for (const repoPath of repos) {
    const repoName = basename(repoPath);
    try {
      const commits = await sampleRepo(repoPath);
      if (commits.length === 0) continue;
      // Feed into git ingestor as a dump { repos: [{ repo, commits }] }
      const dump = { repos: [{ repo: repoName, commits }] };
      const events = gitIngestor.normalize(dump, { userEmails });
      for (const e of events) {
        console.log(JSON.stringify(e));
        total++;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`git adapter: ${repoName}: ${msg.slice(0, 80)}`);
    }
  }
}
console.error(`git adapter: emitted ${total} events`);
