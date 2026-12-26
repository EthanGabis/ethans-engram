import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface DiscoveryResult {
  root: string;
  repos: string[];
  count: number;
}

const SKIP_DIRS = new Set([
  "node_modules", ".venv", "venv", "dist", "build", ".next", "target",
]);

const REPO_CAP = 1000;
const TIMEOUT_MS = 5000;

function walkForRepos(
  dir: string,
  depth: number,
  repos: string[],
  deadline: number,
): void {
  if (repos.length >= REPO_CAP) return;
  if (Date.now() > deadline) return;
  if (depth < 0) return;

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (repos.length >= REPO_CAP) return;
    if (Date.now() > deadline) return;
    if (!entry.isDirectory()) continue;

    const name = entry.name;

    if (name === ".git") {
      repos.push(dir);
      return; // don't recurse into a repo
    }

    // skip hidden dirs (anything starting with '.') and known noise dirs
    if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;

    walkForRepos(join(dir, name), depth - 1, repos, deadline);
  }
}

export function discoverGitRoots(home: string): DiscoveryResult[] {
  const roots = [
    join(home, "Projects"),
    join(home, "code"),
    join(home, "src"),
    join(home, "Desktop", "Projects"),
    join(home, "work"),
  ];

  const deadline = Date.now() + TIMEOUT_MS;
  const results: DiscoveryResult[] = [];

  for (const root of roots) {
    if (!existsSync(root)) continue;

    const repos: string[] = [];
    walkForRepos(root, 3, repos, deadline);

    if (repos.length > 0) {
      results.push({ root, repos, count: repos.length });
    }

    if (Date.now() > deadline) break;
  }

  return results;
}
