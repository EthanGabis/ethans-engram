import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverGitRoots } from "../../src/connectors/git/discovery";

function makeRepo(base: string, ...parts: string[]): void {
  const repoDir = join(base, ...parts);
  const gitDir = join(repoDir, ".git");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

function makeDir(base: string, ...parts: string[]): void {
  mkdirSync(join(base, ...parts), { recursive: true });
}

let home: string;

beforeEach(() => {
  home = join(tmpdir(), `engram-test-${process.pid}-${Date.now()}`);
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("discoverGitRoots", () => {
  test("returns 2 DiscoveryResults for Projects and code", () => {
    // ~/Projects: 2 repos
    makeRepo(home, "Projects", "repo-a");
    makeRepo(home, "Projects", "repo-b");

    // ~/code: 1 nested repo at depth 3
    makeRepo(home, "code", "some-nested", "deep-repo");

    // ~/src: exists but no repos
    makeDir(home, "src");

    // ~/work: does not exist

    const results = discoverGitRoots(home);

    expect(results).toHaveLength(2);

    const projectsResult = results.find((r) => r.root.endsWith("Projects"));
    const codeResult = results.find((r) => r.root.endsWith("code"));

    expect(projectsResult).toBeDefined();
    expect(codeResult).toBeDefined();
  });

  test("Projects has exactly 2 repos (node_modules and .hidden excluded)", () => {
    makeRepo(home, "Projects", "repo-a");
    makeRepo(home, "Projects", "repo-b");
    // should be skipped — inside node_modules
    makeRepo(home, "Projects", "my-proj", "node_modules", "some-dep");
    // should be skipped — hidden dir
    makeRepo(home, "Projects", ".hidden-dir", "nested-repo");

    const results = discoverGitRoots(home);
    const projectsResult = results.find((r) => r.root.endsWith("Projects"));

    expect(projectsResult).toBeDefined();
    expect(projectsResult!.count).toBe(2);
    expect(projectsResult!.repos).toHaveLength(2);
  });

  test("code has 1 repo (deep nested)", () => {
    makeRepo(home, "code", "some-nested", "deep-repo");

    const results = discoverGitRoots(home);
    const codeResult = results.find((r) => r.root.endsWith("code"));

    expect(codeResult).toBeDefined();
    expect(codeResult!.count).toBe(1);
  });

  test("missing ~/src appears in results only if it has repos, empty src omitted", () => {
    makeDir(home, "src");
    makeRepo(home, "Projects", "repo-a");

    const results = discoverGitRoots(home);
    const srcResult = results.find((r) => r.root.endsWith("src"));
    expect(srcResult).toBeUndefined();
  });

  test("missing ~/work does not cause error", () => {
    // ~/work intentionally absent
    makeRepo(home, "Projects", "repo-a");

    expect(() => discoverGitRoots(home)).not.toThrow();

    const results = discoverGitRoots(home);
    const workResult = results.find((r) => r.root.endsWith("work"));
    expect(workResult).toBeUndefined();
  });

  test("hard cap: returns exactly 1000 repos and does not hang", () => {
    // Create 1001 repos under ~/Projects (flat, within depth 1)
    for (let i = 0; i < 1001; i++) {
      makeRepo(home, "Projects", `repo-${i}`);
    }

    const start = Date.now();
    const results = discoverGitRoots(home);
    const elapsed = Date.now() - start;

    const projectsResult = results.find((r) => r.root.endsWith("Projects"));
    expect(projectsResult).toBeDefined();
    expect(projectsResult!.count).toBe(1000);
    expect(projectsResult!.repos).toHaveLength(1000);

    // Should complete well within timeout
    expect(elapsed).toBeLessThan(5000);
  });
});
