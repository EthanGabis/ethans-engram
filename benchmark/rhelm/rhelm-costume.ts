// rhelm-costume.ts — a RHELM character's heterogeneous history → engram Events.
// Maps to EXISTING engram sources (claude/gmail/note) per the verified payload contracts —
// NO engram changes (sources/renderers/atom-rules already exist).
//
//   conversations → claude : per-turn user_said/agent_said, REAL per-turn `timestamp`
//                            (turn {turn,timestamp,message_type,user,assistant,research_document?})
//   emails        → gmail  : ONE .txt = MULTIPLE emails split by a `====` separator; each
//                            {Sender,Recipient,Subject,Summary}; date from filename (date-level)
//   attachments   → note   : SECTION-CHUNKED by markdown `##` (html <h2> → `##`), FULL section
//                            text kept (fidelity = Ethan's choice A); dated via NN→source-conversation
//
// CONTRACTS (silent-drop if scope field missing):
//   claude: scope payload.sessionId · FTS payload.text · type user_said|agent_said
//   gmail : scope payload.thread_id · dedup payload.message_id · FTS subject+snippet · type email_sent|email_received
//   note  : scope payload.day (YYYY-MM-DD) · FTS title+text
// Run with ENGRAM_TZ=UTC (timestamps are tz-naive → treated as UTC).

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "../../src/types";

const DAYKEY = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10); // UTC day bucket

/** "2024-01-01T07:49:00" (tz-naive) → UTC unix sec. */
function parseISO(s: string): number {
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return NaN;
  return Math.floor(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] || 0)) / 1000);
}
/** "01_email_2024_01_01.txt" / "conversation_2024_01_01.json" → that date's 00:00 UTC. */
function dateFromName(s: string): number {
  const m = String(s).match(/(\d{4})_(\d{2})_(\d{2})/);
  if (!m) return NaN;
  return Math.floor(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) / 1000);
}
const addr = (s: string) => { const m = String(s).match(/<([^>]+)>/); return (m ? m[1]! : String(s)).trim().toLowerCase(); };
// Keep the human DISPLAY NAME for the STORED sender/recipient — the gold answers are names
// ("Dr. Samuel Greene", "Ellis Family Blog Subscribers"), not bare addresses. The source carries
// `Display Name <addr>` on every line; addr() above (which strips to the lowercased address) stays
// for the char-identity logic ONLY. Falls back to the raw string when there's no display name.
const displayName = (s: string) => { const t = String(s).trim(); const m = t.match(/^([^<]+)<[^>]+>$/); return m ? m[1]!.trim() : t; };

const ev = (ts: number, source: string, type: string, payload: Record<string, unknown>, active = true): Event =>
  ({ ts, source, type, payload, subjects: [], active } as Event);

/** ONE email .txt → list of emails (blocks split on a line of `=`). */
function parseEmails(text: string): Array<{ sender: string; recipient: string; subject: string; summary: string }> {
  return text.split(/\n=+\n/).map((b) => b.trim()).filter(Boolean).map((b) => {
    const f = (k: string) => { const m = b.match(new RegExp("^" + k + ":\\s*(.*)$", "m")); return m ? m[1]!.trim() : ""; };
    const sm = b.match(/^Summary:\s*([\s\S]*)$/m);
    return { sender: f("Sender"), recipient: f("Recipient"), subject: f("Subject"), summary: sm ? sm[1]!.trim() : "" };
  }).filter((e) => e.sender || e.subject);
}

/** Strip HTML → markdown-ish text (headings → `## `). */
function htmlToText(h: string): string {
  return h
    .replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<head[\s\S]*?<\/head>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _l, t) => "\n## " + String(t).replace(/<[^>]+>/g, "").trim() + "\n")
    .replace(/<li[^>]*>/gi, "\n- ").replace(/<\/p>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n").trim();
}
/** doc → sections (split before each `#{1,3} ` heading; FULL section text kept incl. heading). */
function docSections(text: string, isHtml: boolean): Array<{ title: string; body: string }> {
  const t = isHtml ? htmlToText(text) : text;
  return t.split(/\n(?=#{1,3}\s)/).map((s) => s.trim()).filter(Boolean).map((p) => {
    const hm = p.match(/^#{1,3}\s+(.*)/);
    return { title: hm ? hm[1]!.trim() : "(untitled)", body: p };
  });
}

export interface RhelmStats {
  char: string; convTurns: number; emails: number; docs: number; docSections: number;
  events: number; charEmail: string; span: [number, number];
}

export function costumeCharacter(root: string, char: string): { events: Event[]; stats: RhelmStats } {
  const events: Event[] = [];
  const push = (e: Event) => { (e.payload as Record<string, unknown>).day = DAYKEY(e.ts); events.push(e); };

  // ---- conversations → claude (per-turn, REAL timestamp) ----
  const cdir = join(root, "conversations", char);
  const convFiles = existsSync(cdir) ? readdirSync(cdir).filter((f) => f.endsWith(".json")).sort() : [];
  const convDates = convFiles.map(dateFromName);
  let convTurns = 0;
  for (const f of convFiles) {
    let j: any; try { j = JSON.parse(readFileSync(join(cdir, f), "utf8")); } catch { continue; }
    const sid = `rhelm-${char}-${j.date || f}`;
    for (const turn of (j.conversation || [])) {
      const base = parseISO(turn.timestamp);
      if (!Number.isFinite(base)) continue;
      const u = String(turn.user ?? "").trim(), a = String(turn.assistant ?? "").trim();
      if (u) { push(ev(base, "claude", "user_said", { text: u, sessionId: sid })); convTurns++; }
      if (a) push(ev(base + 5, "claude", "agent_said", { text: a, model: "assistant", sessionId: sid }));
    }
  }

  // ---- emails → gmail (multi-email files; char identity = modal address) ----
  const edir = join(root, "emails", char);
  const emailFiles = existsSync(edir) ? readdirSync(edir).filter((f) => f.endsWith(".txt")).sort() : [];
  const parsed = emailFiles.map((f) => ({ file: f, emails: parseEmails(readFileSync(join(edir, f), "utf8")) }));
  const freq: Record<string, number> = {};
  for (const { emails } of parsed) for (const e of emails) { freq[addr(e.sender)] = (freq[addr(e.sender)] || 0) + 1; freq[addr(e.recipient)] = (freq[addr(e.recipient)] || 0) + 1; }
  const charEmail = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  let emailCount = 0;
  for (const { file, emails } of parsed) {
    const d0 = dateFromName(file); if (!Number.isFinite(d0)) continue;
    emails.forEach((em, i) => {
      const sent = addr(em.sender) === charEmail;
      push(ev(d0 + 9 * 3600 + i * 300, "gmail", sent ? "email_sent" : "email_received", {
        message_id: `${file}#${i}`,
        thread_id: (em.subject || "").toLowerCase().replace(/^\s*(re|fwd):\s*/i, "").trim() || `${file}#${i}`,
        sender: displayName(em.sender), to: [displayName(em.recipient)], cc: [],
        subject: em.subject, snippet: em.summary,
      }, true));
      emailCount++;
    });
  }

  // ---- attachments → note (section-chunked, FULL text, dated via NN→conv) ----
  const adir = join(root, "attachments", char);
  const attFiles = existsSync(adir) ? readdirSync(adir).filter((f) => /\.(md|html)$/.test(f)).sort() : [];
  const dayUsed: Record<string, number> = {};
  let docs = 0, docSecs = 0;
  for (const f of attFiles) {
    const nn = +((f.match(/^(\d+)_/) || [])[1] || 0);
    const convTs = convDates[nn - 1];
    const day0 = Number.isFinite(convTs) ? convTs! : (convDates.find(Number.isFinite) || 0);
    let secs: Array<{ title: string; body: string }>;
    try { secs = docSections(readFileSync(join(adir, f), "utf8"), f.endsWith(".html")); } catch { continue; }
    if (!secs.length) continue;
    docs++;
    const dk = DAYKEY(day0);
    for (const s of secs) {
      const off = (dayUsed[dk] = (dayUsed[dk] || 0) + 1);
      push(ev(day0 + 10 * 3600 + off * 90, "note", "written", { title: s.title, text: s.body }));
      docSecs++;
    }
  }

  events.sort((a, b) => a.ts - b.ts);
  const span: [number, number] = events.length ? [events[0]!.ts, events[events.length - 1]!.ts] : [0, 0];
  return { events, stats: { char, convTurns, emails: emailCount, docs, docSections: docSecs, events: events.length, charEmail, span } };
}
