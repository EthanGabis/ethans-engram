// Gmail auth handler — invoked by `engram auth gmail`. Prompts for IMAP host
// / port / app password, smoke-tests an IMAP login, and persists creds to
// $ENGRAM_GMAIL_CREDS (default ~/.engram/gmail.creds.json, mode 0600).
//
// Extracted from src/cli/commands/auth.ts as part of the connector-colocation
// refactor (Phase 1.5). This is the first auth-bearing connector — the
// `Connector.auth?` field on the colocated interface was introduced in this
// phase. Kept here so `engram auth gmail` lives alongside gmail's other
// per-source files (adapter, normalize, connect, detect, render).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { nowSeconds } from "../../clock";
import { makePrivate, writePrivateFile } from "../../private-files";
import { readPasswordHidden } from "../../cli/commands/auth";

export interface GmailCreds {
  user: string;
  host: string;
  port: number;
  app_password: string;
  created_ts: number;
  folder: string;
}

export interface AuthOpts {
  smokeTestFn?: (creds: GmailCreds) => Promise<void>;
  /** Override interactive prompts for testing. */
  promptFn?: (question: string, defaultVal?: string) => Promise<string>;
  /** Override hidden password prompt for testing. */
  passwordPromptFn?: (question: string) => Promise<string>;
}

function credsPath(): string {
  return process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram", "gmail.creds.json");
}

async function prompt(question: string, defaultVal?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim() || (defaultVal ?? "");
  } finally {
    rl.close();
  }
}

async function smokeTest(creds: GmailCreds): Promise<void> {
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: creds.host,
    port: creds.port,
    secure: true,
    auth: { user: creds.user, pass: creds.app_password },
    logger: false,
  });
  try {
    await client.connect();
    await client.getMailboxLock(creds.folder);
  } finally {
    try { await client.logout(); } catch {}
  }
}

export async function runAuthGmail(opts?: AuthOpts): Promise<{ ok: boolean; path?: string; error?: string }> {
  const path = credsPath();
  const testFn = opts?.smokeTestFn ?? smokeTest;
  const askFn = opts?.promptFn ?? prompt;
  const askPasswordFn = opts?.passwordPromptFn ?? readPasswordHidden;

  if (existsSync(path)) {
    makePrivate(path);
    process.stdout.write(`Creds file already exists at ${path}. Verifying connection...\n`);
    let creds: GmailCreds;
    try {
      creds = JSON.parse(readFileSync(path, "utf-8")) as GmailCreds;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`✗ could not read creds file: ${msg}\n`);
      return { ok: false, error: msg };
    }
    try {
      await testFn(creds);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`✗ smoke test failed: ${msg}\n`);
      return { ok: false, error: msg };
    }
    process.stdout.write(`✓ connected to ${creds.host} as ${creds.user}\n`);
    process.stdout.write(`  creds saved at ${path} (mode 600)\n`);
    return { ok: true, path };
  }

  // Interactive prompts for new creds
  const user = await askFn("Email: ");
  if (!user) {
    process.stderr.write("✗ email is required\n");
    process.exit(1);
  }

  const hostInput = await askFn("IMAP host [imap.gmail.com]: ", "imap.gmail.com");
  const host = hostInput || "imap.gmail.com";

  const portInput = await askFn("IMAP port [993]: ", "993");
  const port = parseInt(portInput || "993", 10);
  if (isNaN(port)) {
    process.stderr.write(`✗ invalid port: ${portInput}\n`);
    process.exit(1);
  }

  process.stdout.write("\nGenerate an App Password at https://myaccount.google.com/apppasswords\n");
  const app_password = await askPasswordFn("App password: ");

  const folder = host === "imap.gmail.com" ? "[Gmail]/All Mail" : "INBOX";

  const creds: GmailCreds = {
    user,
    host,
    port,
    app_password,
    created_ts: nowSeconds(),
    folder,
  };

  // Smoke test BEFORE writing to disk
  try {
    await testFn(creds);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`✗ smoke test failed: ${msg}\n`);
    return { ok: false, error: msg };
  }

  // Persist only after smoke test passes
  writePrivateFile(path, JSON.stringify(creds, null, 2));
  process.stdout.write(`✓ connected to ${host} as ${user}\n`);
  process.stdout.write(`  creds saved at ${path} (mode 600)\n`);
  return { ok: true, path };
}
