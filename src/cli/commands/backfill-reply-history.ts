import { ImapFlow } from "imapflow";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db";
import { upsertReplyHistory } from "../../db/reply-history";

export interface BackfillOpts {
  source: "gmail";
  days?: number;
  credsPath?: string;
  imapClientFactory?: (cfg: any) => ImapFlow;
}

export async function runBackfillReplyHistory(opts: BackfillOpts): Promise<{ inserted: number }> {
  if (opts.source !== "gmail") {
    process.stderr.write(`backfill-reply-history: unsupported source ${opts.source}\n`);
    return { inserted: 0 };
  }

  const db = openDb();
  const days = opts.days ?? 180;
  const credsPath =
    opts.credsPath ?? process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram/gmail.creds.json");
  const creds = JSON.parse(readFileSync(credsPath, "utf8")) as {
    user: string; host: string; port: number; app_password: string;
  };
  const now = Math.floor(Date.now() / 1000);
  const since = now - days * 86400;
  const sinceDate = new Date(since * 1000);
  const userEmail = creds.user.toLowerCase();

  const makeClient = opts.imapClientFactory ?? ((cfg) =>
    new ImapFlow({
      host: cfg.host,
      port: cfg.port,
      secure: true,
      auth: { user: cfg.user, pass: cfg.app_password },
      logger: false,
    }));

  const client = makeClient(creds);
  await client.connect();
  let inserted = 0;
  try {
    // [Gmail]/All Mail contains sent messages too — see src/connectors/gmail/adapter.ts:104.
    await client.mailboxOpen("[Gmail]/All Mail");
    const searchResult = await client.search({ since: sinceDate });
    const uids = Array.isArray(searchResult) ? searchResult : [];
    if (uids.length === 0) return { inserted: 0 };

    // Envelope-only fetch: ~30× cheaper than {source: true}. We only need
    // {from, to, date} to detect outbound + extract conversation_key.
    for await (const msg of client.fetch(uids, { envelope: true, uid: true }, { uid: true })) {
      const fromAddr = (msg.envelope?.from?.[0]?.address ?? "").toLowerCase();
      if (fromAddr !== userEmail) continue; // outbound only
      const ts = Math.floor(new Date(msg.envelope?.date ?? 0).getTime() / 1000);
      if (!ts) continue;
      for (const recipient of msg.envelope?.to ?? []) {
        const to = (recipient.address ?? "").toLowerCase();
        if (!to || to === userEmail) continue;
        upsertReplyHistory(db, "gmail", to, ts);
        inserted += 1;
      }
    }
  } finally {
    await client.logout();
  }
  return { inserted };
}
