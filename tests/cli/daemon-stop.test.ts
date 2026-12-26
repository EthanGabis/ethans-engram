import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopDaemon } from "../../src/daemon-lock";

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "daemon-stop-"));
  previous = process.env.ENGRAM_LOCKFILE;
  process.env.ENGRAM_LOCKFILE = join(dir, "daemon.lock");
});
afterEach(() => {
  if (previous === undefined) delete process.env.ENGRAM_LOCKFILE; else process.env.ENGRAM_LOCKFILE = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("no lock file: nothing to stop", async () => {
  expect(await stopDaemon()).toEqual({ stopped: true, message: "daemon is not running" });
});

test("stops the process in the lock file", async () => {
  const script = join(dir, "daemon.ts");
  writeFileSync(script, "setInterval(() => {}, 1000);");
  const child = Bun.spawn([process.execPath, script]);
  writeFileSync(process.env.ENGRAM_LOCKFILE!, String(child.pid));
  expect((await stopDaemon()).stopped).toBe(true);
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
});

test("never stops a process that is not a daemon", async () => {
  const child = Bun.spawn(["sleep", "30"]);
  writeFileSync(process.env.ENGRAM_LOCKFILE!, String(child.pid));
  try {
    expect((await stopDaemon()).stopped).toBe(false);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  } finally {
    child.kill();
  }
});
