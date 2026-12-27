// Global test preload (wired via bunfig.toml `[test] preload`).

import { afterEach, mock } from "bun:test";
import * as os from "node:os";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Never touch the real ~/.engram. homedir() ignores a later change of HOME, so mock it too: a
// config or daemon lock on the developer's machine must not change a test result.
const home = mkdtempSync(join(tmpdir(), "engram-test-home-"));
mkdirSync(join(home, ".engram"));
process.env.HOME = home;
const realOs = { ...os };
mock.module("node:os", () => ({ ...realOs, default: realOs, homedir: () => process.env.HOME ?? home }));
// A developer can have ENGRAM_DB or ENGRAM_CONFIG set to the real files.
for (const key of Object.keys(process.env)) if (key.startsWith("ENGRAM_")) delete process.env[key];
process.env.ENGRAM_DB = join(home, ".engram", "engram.db");

// Without `env`, Bun starts a child with the environment from before this file ran, which
// has the real HOME. Give every child the test environment instead.
for (const name of ["spawn", "spawnSync"] as const) {
  const original = Bun[name] as (...args: any[]) => any;
  (Bun as any)[name] = (first: any, options?: any) =>
    Array.isArray(first)
      ? original(first, { env: process.env, ...options })
      : original({ env: process.env, ...first });
}

// No test may depend on a model server: a request to this closed port fails at once.
process.env.OLLAMA_HOST = "http://127.0.0.1:9";

// A simulated time also hides newer memory, so it must not stay on for the next test file. The
// order of the files is not the same on every machine.
const { clearSimulatedTime } = await import("../src/clock");
afterEach(clearSimulatedTime);
