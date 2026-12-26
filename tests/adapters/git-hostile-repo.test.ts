// A repo that the user only downloaded can carry a hostile .git/config. To read its
// history must not run a program that the config names.

import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "engram-hostile-git-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function git(repo: string, args: string[], stdin?: string): string {
  const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@x.com", ...args], {
    env: process.env,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

function makeRepo(name: string): { root: string; repo: string; marker: string; payload: string } {
  const root = join(dir, name);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "first"]);
  const marker = join(root, "executed");
  const payload = join(root, "payload.sh");
  writeFileSync(payload, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(payload, 0o755);
  return { root, repo, marker, payload };
}

function runAdapter(root: string): string {
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ sources: { git: { roots: [root] } } }));
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../../src/connectors/git/adapter.ts")], {
    env: { ...process.env, ENGRAM_CONFIG: config, ENGRAM_DB: join(root, "engram.db") },
  });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}

describe("git adapter on a hostile repo", () => {
  it("does not run gpg.program from the repo config", () => {
    const { root, repo, marker, payload } = makeRepo("gpg");
    // A commit with a signature header makes `git log` call gpg when log.showSignature is on.
    const raw = git(repo, ["cat-file", "commit", "HEAD"]);
    const signed = raw.replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n") + "\n";
    git(repo, ["update-ref", "HEAD", git(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], signed)]);
    git(repo, ["config", "log.showSignature", "true"]);
    git(repo, ["config", "gpg.program", payload]);

    const out = runAdapter(root);
    expect(existsSync(marker)).toBe(false);
    expect(out).toContain('"message":"first"');
  });

  it("does not fetch missing objects through a remote command from the repo config", () => {
    const { root, repo, marker, payload } = makeRepo("promisor");
    const blob = git(repo, ["rev-parse", "HEAD:a.txt"]);
    rmSync(join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    expect(readdirSync(join(repo, ".git/objects", blob.slice(0, 2)))).toEqual([]);
    git(repo, ["config", "core.repositoryFormatVersion", "1"]);
    git(repo, ["config", "extensions.partialClone", "origin"]);
    git(repo, ["config", "remote.origin.url", `ext::${payload}`]);
    git(repo, ["config", "remote.origin.promisor", "true"]);
    git(repo, ["config", "protocol.ext.allow", "always"]);

    runAdapter(root);
    expect(existsSync(marker)).toBe(false);
  });
});
