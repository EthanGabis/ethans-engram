#!/usr/bin/env bun
// Gmail adapter. Default path: live IMAP via imapflow + mailparser, reading
// creds from ~/.engram/gmail.creds.json (written by `engram auth gmail`).
// Fallback path: `--fixture <dir|file>` reads Gmail-API-shaped JSON dumps
// from tests/fixtures/private/gmail/ (preserved for tests + local debugging).
//
// Usage:
//   bun scripts/adapters/gmail.ts                                 # IMAP (default)
//   bun scripts/adapters/gmail.ts --fixture ~/gmail-export.json   # fixture mode
//   bun scripts/adapters/gmail.ts --since-ts 1777000000           # only events >= unix ts
//   bun scripts/adapters/gmail.ts --until-ts 1777999999           # only events <= unix ts
//   bun scripts/adapters/gmail.ts | engram ingest

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { ParsedMail } from "mailparser";
import { gmailIngestor, type ImapEnvelope } from "./normalize";
import { loadConfig } from "../../config";
import { openDb, defaultDbPath } from "../../db";
import { getUserIdentity, userEmailSet } from "../../identity";
import type { Event } from "../../types";

// ---------------------------------------------------------------------------
// Arg parsing — mirrors git.ts / calendar.ts
// ---------------------------------------------------------------------------

function parseUnixTsFromArgv(argv: string[], flag: string): number {
  const idx = argv.indexOf(flag);
  if (idx === -1) return -1;
  const val = argv[idx + 1];
  const n = Number(val);
  if (!val || !Number.isFinite(n) || n < 0) {
    process.stderr.write(`gmail adapter: invalid value for ${flag}: ${val}\n`);
    process.exit(1);
  }
  return n;
}

function parseStringFlagFromArgv(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = argv[idx + 1];
  if (!val || val.startsWith("--")) return undefined;
  return val;
}

// Strip --flags and their values to find positional args (back-compat: the
// old fixture-mode signature accepted a bare positional path).
function positionalArgsFromArgv(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i]!.startsWith("--")) {
      i++;
      continue;
    }
    out.push(argv[i]!);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Creds
// ---------------------------------------------------------------------------

interface GmailCreds {
  user: string;
  host: string;
  port: number;
  app_password: string;
  created_ts: number;
  folder?: string;
}

function credsPath(): string {
  return process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram", "gmail.creds.json");
}

function loadCreds(): GmailCreds | null {
  const p = credsPath();
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as Partial<GmailCreds>;
    if (!parsed.user || !parsed.host || !parsed.app_password) return null;
    return {
      user: parsed.user,
      host: parsed.host,
      port: parsed.port ?? 993,
      app_password: parsed.app_password,
      created_ts: parsed.created_ts ?? 0,
      folder: parsed.folder,
    };
  } catch {
    return null;
  }
}

function pickFolder(creds: GmailCreds, configFolder: string | undefined): string {
  if (configFolder) return configFolder;
  if (creds.folder) return creds.folder;
  if (creds.host === "imap.gmail.com") return "[Gmail]/All Mail";
  return "INBOX";
}

// ---------------------------------------------------------------------------
// Fixture mode (backward-compat)
// ---------------------------------------------------------------------------

function collectFixtureEvents(
  fixturePath: string,
  sinceS: number,
  untilS: number,
  userEmails: string[],
  userSentThreads: Set<string>,
): Event[] {
  if (!existsSync(fixturePath)) {
    process.stderr.write(`gmail adapter: fixture path not found: ${fixturePath}\n`);
    process.exit(1);
  }
  const stat = statSync(fixturePath);
  const files = stat.isDirectory()
    ? readdirSync(fixturePath)
        .filter((f) => f.endsWith(".json"))
        .map((f) => join(fixturePath, f))
    : [fixturePath];

  const out: Event[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf-8"));
      const events = gmailIngestor.normalize(raw, {
        sourcePath: file,
        userEmails,
        userSentThreads,
      });
      for (const e of events) {
        if (e.ts < sinceS || e.ts > untilS) continue;
        out.push(e);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`gmail adapter: ${file}: ${msg.slice(0, 80)}\n`);
    }
  }
  return out;
}

// Pre-compute, before normalize() runs, the set of thread IDs in which the
// user has already sent at least one message — derived from raw_events. The
// classifier uses this to mark inbound messages on threads I've replied to
// as ACTIVE (the new rule replaces the old "user in to:" heuristic, which
// flagged broadcast emails addressed to me directly as actively-engaged).
//
// The join through `event_subjects` (subject_kind='thread') is indexed via
// idx_event_subjects_kind / idx_event_subjects_subject + idx_raw_events_*,
// so this is a single bounded scan per adapter run, not per-message.
function preComputeUserSentThreads(db: Database, emails: string[]): Set<string> {
  if (emails.length === 0) return new Set();
  const lc = emails.map((e) => e.toLowerCase());
  const placeholders = lc.map(() => "?").join(",");
  const rows = db
    .query(
      `SELECT DISTINCT s.subject_id AS tid
       FROM raw_events e
       JOIN event_subjects s ON s.event_id = e.id
       WHERE e.source = 'gmail' AND e.type = 'email_sent'
         AND s.subject_kind = 'thread'
         AND lower(json_extract(e.payload, '$.sender')) IN (${placeholders})`,
    )
    .all(...lc) as { tid: string | null }[];
  const out = new Set<string>();
  for (const r of rows) {
    if (r.tid) out.add(r.tid);
  }
  return out;
}

// ---------------------------------------------------------------------------
// IMAP mode
// ---------------------------------------------------------------------------

// Minimal subset of ImapFlow's API that this adapter uses — injectable for tests.
export interface ImapClient {
  connect(): Promise<void>;
  getMailboxLock(folder: string): Promise<{ release(): void }>;
  search(criteria: unknown, opts?: unknown): Promise<number[] | false>;
  fetch(
    uids: number[],
    opts: unknown,
    fetchOpts?: unknown,
  ): AsyncIterable<{
    uid?: number;
    envelope?: unknown;
    source?: Buffer;
    threadId?: string | null;
  }>;
  logout(): Promise<void>;
}

export type ImapClientFactory = (config: {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
  logger: false;
}) => ImapClient;

async function collectImapEvents(
  creds: GmailCreds,
  folder: string,
  sinceS: number,
  untilS: number,
  userEmails: string[],
  userSentThreads: Set<string>,
  makeClient: ImapClientFactory,
): Promise<Event[]> {
  const client = makeClient({
    host: creds.host,
    port: creds.port,
    secure: true,
    auth: { user: creds.user, pass: creds.app_password },
    logger: false,
  });

  try {
    await client.connect();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`gmail adapter: connection failed: ${msg}\n`);
    process.exit(1);
  }

  const out: Event[] = [];
  let lock: { release(): void } | null = null;
  try {
    try {
      lock = await client.getMailboxLock(folder);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`gmail adapter: failed to open ${folder}: ${msg}\n`);
      process.exit(1);
    }

    // IMAP SINCE/BEFORE are date-only — broader window that we re-filter below
    const searchCriteria = {
      since: new Date(sinceS * 1000),
      before: new Date((untilS + 86400) * 1000), // pad one day to avoid BEFORE off-by-one
    };

    let uids: number[] | false;
    try {
      uids = await client.search(searchCriteria, { uid: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`gmail adapter: search failed: ${msg}\n`);
      return out;
    }

    if (!uids || uids.length === 0) {
      return out;
    }

    // KNOWN LIMITATION (Opus Critical #3 — within-fetch UID-order race):
    // client.fetch(...) returns messages in UID order, NOT date order. If an
    // email_sent and email_received in the same thread arrive in one fetch
    // and the sent has a LOWER UID, insertEvent processes them in that order:
    // (a) sent enters first, but its retroactive trigger finds NO prior received
    //     because the received row hasn't been inserted yet.
    // (b) received enters next, but the IMAP-path classifier (ctx.userSentThreads
    //     was pre-computed at fetch start, before this fetch's sent) does NOT
    //     see the just-inserted sent.
    // → received enters as active=0 permanently for this v1.
    // Recovery requires a manual cascade-dirty re-run (which re-computes
    // userSentThreads from the now-committed DB) OR a future v2 fix.
    // See: tests/db/retroactive-thread.test.ts — it.skip "IMAP race (v1 gap)".
    for await (const msg of client.fetch(
      uids,
      { envelope: true, source: true, uid: true, threadId: true },
      { uid: true },
    )) {
      let parsed: ParsedMail | null = null;
      if (msg.source) {
        try {
          parsed = await simpleParser(msg.source);
        } catch {
          parsed = null; // fall through to envelope-only
        }
      }

      const envelope = (msg.envelope ?? null) as ImapEnvelope | null;
      const threadId = msg.threadId ?? null;

      const event = gmailIngestor.normalizeImap(
        { parsed, envelope, threadId },
        { userEmails, userSentThreads },
      );
      if (!event) continue;
      if (event.ts < sinceS || event.ts > untilS) continue;
      out.push(event);
    }
  } finally {
    if (lock) {
      try {
        lock.release();
      } catch {
        // best-effort
      }
    }
    try {
      await client.logout();
    } catch {
      // best-effort
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Public entry point (also used in-process by tests)
// ---------------------------------------------------------------------------

export interface RunGmailAdapterOpts {
  argv?: string[];
  makeImapClient?: ImapClientFactory;
}

export interface RunGmailAdapterResult {
  events: Event[];
}

export async function runGmailAdapter(
  opts: RunGmailAdapterOpts = {},
): Promise<RunGmailAdapterResult> {
  const argv = opts.argv ?? process.argv.slice(2);

  const sinceArg = parseUnixTsFromArgv(argv, "--since-ts");
  const untilArg = parseUnixTsFromArgv(argv, "--until-ts");
  const sinceS = sinceArg === -1 ? 0 : sinceArg;
  const untilS = untilArg === -1 ? Math.floor(Date.now() / 1000) : untilArg;

  const cfg = loadConfig();
  const _db = openDb(defaultDbPath());
  const _identity = getUserIdentity(_db);
  const userEmails = _identity
    ? Array.from(userEmailSet(_identity))
    : cfg.user?.primary?.email ? [cfg.user.primary.email] : [];

  // Load IMAP creds eagerly so the merged identity set (userEmails + creds.user)
  // is available BEFORE we pre-compute the IMAP path's userSentThreads. Without
  // this, an IMAP-only user (creds present but no engram identity row) would
  // get an empty userSentThreads set and the new classifier would mark every
  // received message as passive. loadCreds() is a safe file-read that returns
  // null when no creds file exists, so calling it in the fixture branch too is
  // harmless. (Opus Critical #4: hoist mergedUserEmails above the pre-compute.)
  const creds = loadCreds();
  const mergedUserEmails = creds
    ? Array.from(new Set([...userEmails, creds.user].map((e) => e.toLowerCase())))
    : userEmails.map((e) => e.toLowerCase());

  // Pre-compute, while the DB handle is open, the set of threads in which the
  // user has previously sent at least one message. Two separate snapshots:
  //   - fixtureUserSentThreads: identity-only emails. Fixture mode predates
  //     IMAP creds and should not silently pull in a not-yet-configured user.
  //   - imapUserSentThreads: merged set (identity + creds.user). The IMAP path
  //     uses creds.user as ground truth so this works even when no engram
  //     identity row exists yet.
  const fixtureUserSentThreads = preComputeUserSentThreads(_db, userEmails);
  const imapUserSentThreads = preComputeUserSentThreads(_db, mergedUserEmails);

  _db.close();
  const configFolder = cfg.sources?.gmail?.folder;

  // Fixture mode precedence:
  // 1. --fixture flag (explicit CLI override, always wins)
  // 2. bare positional arg (back-compat)
  // 3. config.sources.gmail.mode === "fixture" AND fixture_path set
  // 4. mode === "imap" → IMAP regardless of fixture_path
  // 5. mode undefined: creds exist → IMAP; fixture_path set → fixture; else error
  const fixtureFlag = parseStringFlagFromArgv(argv, "--fixture");
  const positional = positionalArgsFromArgv(argv);
  const configFixture = cfg.sources?.gmail?.fixture_path;
  const configMode = cfg.sources?.gmail?.mode;

  let fixturePath: string | undefined;
  if (fixtureFlag) {
    fixturePath = fixtureFlag;
  } else if (positional.length > 0) {
    fixturePath = positional[0]!;
  } else if (configMode === "fixture") {
    fixturePath = configFixture;
  } else if (configMode !== "imap") {
    // mode undefined: fall back to creds-presence heuristic
    if (!existsSync(credsPath()) && configFixture) fixturePath = configFixture;
  }

  if (fixturePath) {
    const events = collectFixtureEvents(
      fixturePath,
      sinceS,
      untilS,
      userEmails,
      fixtureUserSentThreads,
    );
    return { events };
  }

  // Default path: IMAP. `creds` and `mergedUserEmails` were resolved above so
  // their values are visible to the DB pre-compute; just re-use them here.
  if (!creds) {
    process.stderr.write("gmail: no credentials. run: engram auth gmail\n");
    return { events: [] };
  }

  const folder = pickFolder(creds, configFolder);

  const defaultFactory: ImapClientFactory = (config) =>
    new ImapFlow(config) as unknown as ImapClient;
  const makeClient = opts.makeImapClient ?? defaultFactory;

  const events = await collectImapEvents(
    creds,
    folder,
    sinceS,
    untilS,
    mergedUserEmails,
    imapUserSentThreads,
    makeClient,
  );
  return { events };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  runGmailAdapter()
    .then(({ events }) => {
      for (const e of events) {
        console.log(JSON.stringify(e));
      }
      process.stderr.write(`gmail adapter: emitted ${events.length} events\n`);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`gmail adapter: fatal: ${msg}\n`);
      process.exit(1);
    });
}
