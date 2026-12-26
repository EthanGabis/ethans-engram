// tests/setup.ts must keep the suite and its child processes away from the real ~/.engram.

import { expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defaultDbPath } from "../src/db";

const show = ["sh", "-c", "echo $HOME; echo $ENGRAM_DB"];

it("tests use a temporary home and database", () => {
  expect(homedir().startsWith(tmpdir())).toBe(true);
  expect(defaultDbPath().startsWith(tmpdir())).toBe(true);
});

it("a child process without an explicit env gets the same temporary paths", async () => {
  const expected = `${homedir()}\n${defaultDbPath()}\n`;
  expect(Bun.spawnSync(show).stdout.toString()).toBe(expected);
  expect(Bun.spawnSync({ cmd: show }).stdout.toString()).toBe(expected);
  expect(await new Response(Bun.spawn(show, { stdout: "pipe" }).stdout).text()).toBe(expected);
});

it("an import of the CLI module does not run a command", () => {
  const home = mkdtempSync(join(tmpdir(), "engram-import-"));
  mkdirSync(join(home, ".engram"));
  writeFileSync(join(home, ".engram", ".onboarded"), "{}");
  const db = join(home, ".engram", "engram.db");
  const cli = join(import.meta.dir, "../src/cli/index.ts");
  const r = Bun.spawnSync(["bun", "-e", `await import(${JSON.stringify(cli)}); await Bun.sleep(200)`], {
    env: { ...process.env, HOME: home, ENGRAM_DB: db },
  });
  expect(r.exitCode).toBe(0);
  expect(existsSync(db)).toBe(false);
  rmSync(home, { recursive: true, force: true });
});
