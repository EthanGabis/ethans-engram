import { ImapFlow } from "imapflow";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ScanOpts {
  days?: number;
  credsPath?: string;
  imapClientFactory?: (cfg: any) => ImapFlow;
  userEmails?: string[];
}

export interface SenderRow {
  sender: string;
  domain: string;
  count: number;
  has_list_unsubscribe: number; // fraction 0-1
  has_precedence_bulk: number;
  has_auto_submitted: number;
  list_ids: string[];
  sample_subjects: string[];
  user_replied: boolean;
  score: number; // 0-100 clamped
  default_hide: boolean; // score >= 50
}

export interface ScanReport {
  source: "gmail";
  scanned_ts: number;
  window_days: number;
  total_messages: number;
  senders: SenderRow[];
}

const NOREPLY_LOCAL =
  /^(no-?reply|donotreply|notifications?|alerts?|news|marketing|hello|info|team|support|hi)$/i;

export async function scanGmail(opts: ScanOpts = {}): Promise<ScanReport> {
  const days = opts.days ?? 14;
  const credsPath =
    opts.credsPath ?? process.env.ENGRAM_GMAIL_CREDS ?? join(homedir(), ".engram/gmail.creds.json");
  const creds = JSON.parse(readFileSync(credsPath, "utf8")) as {
    user: string;
    host: string;
    port: number;
    app_password: string;
  };

  const now = Math.floor(Date.now() / 1000);
  const since = now - days * 86400;
  const sinceDate = new Date(since * 1000);

  const makeClient =
    opts.imapClientFactory ??
    ((cfg: any) =>
      new ImapFlow({
        host: cfg.host,
        port: cfg.port,
        secure: true,
        auth: { user: cfg.user, pass: cfg.app_password },
        logger: false,
      }));

  const client = makeClient(creds);
  await client.connect();

  const senderMap = new Map<
    string,
    {
      count: number;
      lu: number;
      bulk: number;
      auto: number;
      listIds: Set<string>;
      subjects: string[];
      userReplied: boolean;
    }
  >();
  const userEmails = new Set((opts.userEmails ?? [creds.user]).map((e) => e.toLowerCase()));

  try {
    await client.mailboxOpen("INBOX");
    const searchResult = await client.search({ since: sinceDate });
    const uids = Array.isArray(searchResult) ? searchResult : [];
    if (uids.length === 0) {
      await client.logout();
      return { source: "gmail", scanned_ts: now, window_days: days, total_messages: 0, senders: [] };
    }

    // imapflow `headers: string[]` returns only the listed headers as `msg.headers: Buffer`.
    // This is the documented header-only fetch path — ~30× cheaper than `source: true`.
    // Ref: imap-flow.d.ts `FetchQueryObject.headers` and `FetchMessageObject.headers`.
    for await (const msg of client.fetch(
      uids,
      {
        envelope: true,
        uid: true,
        headers: ["list-unsubscribe", "list-id", "precedence", "auto-submitted"],
      },
      { uid: true },
    )) {
      const headers = parseRawHeaders(msg.headers);
      const fromAddr = (msg.envelope?.from?.[0]?.address ?? "").toLowerCase();
      const toAddrs = (msg.envelope?.to ?? []).map((a) => (a.address ?? "").toLowerCase());
      const subject = msg.envelope?.subject ?? "";

      if (!fromAddr) continue;

      // Outbound (we sent it) — flip "user_replied" for the recipients
      if (userEmails.has(fromAddr)) {
        for (const to of toAddrs) {
          if (userEmails.has(to)) continue;
          ensure(senderMap, to).userReplied = true;
        }
        continue;
      }

      const e = ensure(senderMap, fromAddr);
      e.count += 1;
      if (headers["list-unsubscribe"]) e.lu += 1;
      if (headers["list-id"]) e.listIds.add(headers["list-id"]);
      if ((headers["precedence"] ?? "").toLowerCase().match(/bulk|list/)) e.bulk += 1;
      if ((headers["auto-submitted"] ?? "").toLowerCase().startsWith("auto-")) e.auto += 1;
      if (e.subjects.length < 3 && subject) e.subjects.push(subject);
    }
  } finally {
    await client.logout();
  }

  return scoreSenderMap(senderMap, days, now);
}

/** Score an aggregated sender map into a ScanReport. Shared by scanGmail (live
 *  IMAP inbox) and scanGmailFromDb (stored raw_events — the re-narration data),
 *  so the scoring formula lives in exactly one place. */
export function scoreSenderMap(senderMap: Map<string, any>, days: number, now: number): ScanReport {
  const senders: SenderRow[] = [];
  for (const [sender, agg] of senderMap.entries()) {
    if (agg.count === 0) continue;
    const domain = sender.includes("@") ? sender.slice(sender.lastIndexOf("@") + 1) : "";
    const local = sender.includes("@") ? sender.slice(0, sender.lastIndexOf("@")) : sender;
    const luFrac = agg.lu / agg.count;
    const bulkFrac = agg.bulk / agg.count;
    const autoFrac = agg.auto / agg.count;
    const noreplyLocal = NOREPLY_LOCAL.test(local);

    let score = 0;
    if (luFrac >= 0.5) score += 50;
    if (bulkFrac >= 0.5) score += 30;
    if (autoFrac >= 0.5) score += 30;
    if (noreplyLocal) score += 15;
    if (agg.count >= 10) score += 10;
    if (agg.userReplied) score -= 40;
    // "No reply yet" sentinel — only sticky for high-volume senders (gate at count>=5)
    else if (agg.count >= 5) score += 5;
    score = Math.max(0, Math.min(100, score));

    senders.push({
      sender,
      domain,
      count: agg.count,
      has_list_unsubscribe: round(luFrac),
      has_precedence_bulk: round(bulkFrac),
      has_auto_submitted: round(autoFrac),
      list_ids: Array.from(agg.listIds),
      sample_subjects: agg.subjects,
      user_replied: agg.userReplied,
      score,
      default_hide: score >= 50,
    });
  }
  senders.sort((a, b) => b.score - a.score || b.count - a.count);
  return {
    source: "gmail",
    scanned_ts: now,
    window_days: days,
    total_messages: senders.reduce((s, r) => s + r.count, 0),
    senders,
  };
}

/** Score senders from STORED gmail events (the re-narration data) using the
 *  SAME formula as the live IMAP scan. normalize.ts already extracted the
 *  spam-signal headers (list_unsubscribe / list_id / precedence / auto_submitted)
 *  into each event's payload, so no re-fetch is needed — this scans exactly the
 *  data being narrated. `since` (unix s, default 0 = all stored) bounds the window. */
export function scanGmailFromDb(
  db: import("bun:sqlite").Database,
  opts: { since?: number; userEmails?: string[]; now?: number } = {},
): ScanReport {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const since = opts.since ?? 0;
  const userEmails = new Set((opts.userEmails ?? []).map((e) => e.toLowerCase()));
  const senderMap = new Map<string, any>();

  // Outbound first — mark recipients as replied-to (mirrors the IMAP path).
  for (const r of db
    .query("SELECT payload FROM raw_events WHERE source='gmail' AND type='email_sent' AND ts>=?")
    .all(since) as any[]) {
    let p: any; try { p = JSON.parse(r.payload); } catch { continue; }
    const tos: string[] = Array.isArray(p.to) ? p.to : typeof p.to === "string" ? [p.to] : [];
    for (const to of tos) {
      const a = String(to).toLowerCase();
      if (a && !userEmails.has(a)) ensure(senderMap, a).userReplied = true;
    }
  }
  // Inbound — aggregate per sender.
  for (const r of db
    .query("SELECT payload FROM raw_events WHERE source='gmail' AND type='email_received' AND ts>=?")
    .all(since) as any[]) {
    let p: any; try { p = JSON.parse(r.payload); } catch { continue; }
    const from = String(p.sender ?? "").toLowerCase();
    if (!from || userEmails.has(from)) continue;
    const e = ensure(senderMap, from);
    e.count += 1;
    if (p.list_unsubscribe) e.lu += 1;
    if (p.list_id) e.listIds.add(String(p.list_id));
    if (/bulk|list/.test(String(p.precedence ?? "").toLowerCase())) e.bulk += 1;
    if (String(p.auto_submitted ?? "").toLowerCase().startsWith("auto-")) e.auto += 1;
    if (e.subjects.length < 3 && p.subject) e.subjects.push(String(p.subject));
  }
  const days = since ? Math.round((now - since) / 86400) : 0;
  return scoreSenderMap(senderMap, days, now);
}

function ensure(m: Map<string, any>, key: string) {
  let v = m.get(key);
  if (!v) {
    v = { count: 0, lu: 0, bulk: 0, auto: 0, listIds: new Set<string>(), subjects: [], userReplied: false };
    m.set(key, v);
  }
  return v;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Parse a raw RFC822 header buffer (or string) into a case-insensitive
 * name → value map. Multi-line continuations (RFC 5322 §2.2.3) are joined
 * on whitespace before splitting.
 */
function parseRawHeaders(raw: Buffer | string | undefined | null): Record<string, string> {
  if (!raw) return {};
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  // Join folded continuations: any CRLF followed by space/tab becomes a single space
  const unfolded = text.replace(/\r\n[ \t]+/g, " ");
  const lines = unfolded.split(/\r\n/);
  const out: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name && value) out[name] = value;
  }
  return out;
}
