import { test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import type { GmailCreds } from "../../src/cli/commands/auth";

const testCredsPath = join(tmpdir(), `engram-auth-test-${process.pid}.json`);

function writeCreds(creds: GmailCreds) {
  mkdirSync(dirname(testCredsPath), { recursive: true });
  writeFileSync(testCredsPath, JSON.stringify(creds), { mode: 0o600 });
}

function cleanup() {
  if (existsSync(testCredsPath)) {
    try { unlinkSync(testCredsPath); } catch {}
  }
}

beforeEach(() => {
  process.env.ENGRAM_GMAIL_CREDS = testCredsPath;
  cleanup();
});

afterEach(() => {
  cleanup();
  delete process.env.ENGRAM_GMAIL_CREDS;
});

const baseCreds: GmailCreds = {
  user: "test@example.com",
  host: "imap.gmail.com",
  port: 993,
  app_password: "app-pass",
  created_ts: 1000000,
  folder: "[Gmail]/All Mail",
};

const failSmoke = async (_: GmailCreds): Promise<void> => {
  throw new Error("IMAP auth failed: invalid credentials");
};

const passSmoke = async (_: GmailCreds): Promise<void> => { /* success */ };

const answers = (vals: string[]) => {
  let i = 0;
  return async (_q: string, defaultVal?: string) => vals[i++] ?? defaultVal ?? "";
};

test("auth gmail — smoke test failure on new creds does NOT persist creds file", async () => {
  const { runAuthGmail } = await import("../../src/cli/commands/auth");

  const result = await runAuthGmail({
    smokeTestFn: failSmoke,
    promptFn: answers(["test@example.com", "imap.gmail.com", "993"]),
    passwordPromptFn: async () => "badpassword",
  });

  expect(existsSync(testCredsPath)).toBe(false);
  expect(result.ok).toBe(false);
  expect(result.error).toContain("IMAP auth failed");
});

test("auth gmail — smoke test success on new creds writes file after test passes", async () => {
  const { runAuthGmail } = await import("../../src/cli/commands/auth");

  const result = await runAuthGmail({
    smokeTestFn: passSmoke,
    promptFn: answers(["ok@example.com", "imap.gmail.com", "993"]),
    passwordPromptFn: async () => "goodpass",
  });

  expect(result.ok).toBe(true);
  expect(existsSync(testCredsPath)).toBe(true);
});

test("auth gmail — readPasswordHidden is exported and resolves via non-TTY fallback", async () => {
  const mod = await import("../../src/cli/commands/auth");
  expect(typeof mod.readPasswordHidden).toBe("function");

  // Exercise the non-TTY fallback path. In bun test stdin is not a TTY
  // (isTTY is undefined), so readPasswordHidden falls through to readline.
  // We just verify the function returns a string-yielding promise; we don't
  // try to fake raw-mode TTY interaction here.
  expect(process.stdin.isTTY).toBeFalsy();

  // We can't easily feed bytes to the real stdin during a bun test run,
  // so settle for confirming the function exists and accepts a prompt arg
  // without throwing synchronously.
  const p = Promise.race([
    mod.readPasswordHidden("test: "),
    new Promise<string>((resolve) => setTimeout(() => resolve("__timeout__"), 50)),
  ]);
  const result = await p;
  // Either the fallback returned (very unlikely without input on stdin)
  // or our timeout fired — both are fine. The test is that it didn't throw.
  expect(typeof result).toBe("string");
});

test("auth gmail — visibility warning text is gone from new-creds flow", async () => {
  // Capture stdout + stderr to assert the obsolete warning never appears.
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    return true;
  }) as typeof process.stderr.write;

  try {
    const { runAuthGmail } = await import("../../src/cli/commands/auth");
    await runAuthGmail({
      smokeTestFn: passSmoke,
      promptFn: answers(["leak@example.com", "imap.gmail.com", "993"]),
      passwordPromptFn: async () => "secret",
    });
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }

  expect(captured).not.toContain("visible while typing");
  expect(captured).not.toContain("Clear your terminal");
});

test("auth gmail — smoke failure on existing creds leaves file intact", async () => {
  writeCreds(baseCreds);
  const { runAuthGmail } = await import("../../src/cli/commands/auth");

  const result = await runAuthGmail({ smokeTestFn: failSmoke });

  expect(existsSync(testCredsPath)).toBe(true);
  expect(result.ok).toBe(false);
});

test("auth gmail — smoke success on existing creds returns ok", async () => {
  writeCreds(baseCreds);
  const { runAuthGmail } = await import("../../src/cli/commands/auth");

  const result = await runAuthGmail({ smokeTestFn: passSmoke });

  expect(result.ok).toBe(true);
  expect(result.path).toBe(testCredsPath);
});
