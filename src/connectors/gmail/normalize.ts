// Gmail ingestor.
// Takes a Gmail-API-shaped threads dump and emits one event per message.
// Subjects:
//   - sender       → person · actor
//   - recipients   → person · participant
//   - thread_id    → thread · container
// Dumb-system: no parsing heuristics, no importance classification. Just
// faithful translation of source fields.

import type { Event, IngestContext, Ingestor, Subject } from "../../types";
import type { ParsedMail, AddressObject } from "mailparser";

function normalizeEmail(s: string): string {
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1]! : s).trim().toLowerCase();
}

function makeIsUser(userEmails: string[] | undefined): (email: string) => boolean {
  const set = new Set((userEmails ?? []).map((e) => e.toLowerCase()));
  return (email: string) => set.has(email);
}

interface GmailMessage {
  date?: string;
  id?: string;
  sender?: string;
  subject?: string;
  snippet?: string;
  toRecipients?: string[];
  ccRecipients?: string[];
}

interface GmailThread {
  id?: string;
  messages?: GmailMessage[];
}

interface GmailDump {
  threads?: GmailThread[];
}

// IMAP envelope address shape (from imapflow). Duplicated here to avoid a
// runtime import of imapflow in code paths that only parse fixtures.
export interface ImapEnvelopeAddress {
  name?: string | null;
  address?: string | null;
}

export interface ImapEnvelope {
  date?: Date | string | null;
  subject?: string | null;
  from?: ImapEnvelopeAddress[] | null;
  to?: ImapEnvelopeAddress[] | null;
  cc?: ImapEnvelopeAddress[] | null;
  messageId?: string | null;
}

export interface ImapNormalizeInput {
  parsed?: ParsedMail | null;     // may be missing if simpleParser failed
  envelope?: ImapEnvelope | null; // always present from imapflow
  threadId?: string | null;       // gmail X-GM-THRID surfaced by imapflow
}

export interface ImapNormalizeCtx extends IngestContext {
  userEmails?: string[];
  // Pre-computed set of thread IDs in which the user has previously sent a
  // message (snapshot from raw_events at adapter start). When DEFINED (even
  // as an empty Set), normalizeImap uses the NEW classifier rule:
  //   active = userSent || userHasRepliedInThread
  // When UNDEFINED, normalizeImap falls back to the OLD "directlyAddressed"
  // rule so legacy callers (e.g. scripts/replay.ts and pre-rule tests) keep
  // their original behavior. The "missing field = legacy" signal is explicit
  // and grep-able.
  userSentThreads?: Set<string>;
}

function extractAddresses(ao: AddressObject | AddressObject[] | undefined): string[] {
  if (!ao) return [];
  const list = Array.isArray(ao) ? ao : [ao];
  const out: string[] = [];
  for (const group of list) {
    for (const v of group.value ?? []) {
      if (v.address) out.push(normalizeEmail(v.address));
    }
  }
  return out;
}

function envelopeAddresses(addrs: ImapEnvelopeAddress[] | null | undefined): string[] {
  if (!addrs) return [];
  return addrs
    .map((a) => (a.address ? normalizeEmail(a.address) : ""))
    .filter((s) => s.length > 0);
}

function addressesText(
  ao: AddressObject | AddressObject[] | undefined,
  fallback: ImapEnvelopeAddress[] | null | undefined,
): string {
  if (ao) {
    const list = Array.isArray(ao) ? ao : [ao];
    const texts = list.map((g) => g.text ?? "").filter((t) => t.length > 0);
    if (texts.length > 0) return texts.join(", ");
  }
  if (fallback) {
    return fallback
      .map((a) => a.address ?? "")
      .filter((s) => s.length > 0)
      .join(", ");
  }
  return "";
}

function firstAddressText(
  ao: AddressObject | AddressObject[] | undefined,
  fallback: ImapEnvelopeAddress[] | null | undefined,
): string {
  if (ao) {
    const list = Array.isArray(ao) ? ao : [ao];
    for (const g of list) {
      if (g.text) return g.text;
      if (g.value && g.value[0]?.address) return g.value[0].address;
    }
  }
  if (fallback && fallback[0]?.address) return fallback[0].address;
  return "unknown";
}

function firstAddress(
  ao: AddressObject | AddressObject[] | undefined,
  fallback: ImapEnvelopeAddress[] | null | undefined,
): string {
  if (ao) {
    const list = Array.isArray(ao) ? ao : [ao];
    for (const g of list) {
      if (g.value && g.value[0]?.address) return normalizeEmail(g.value[0].address);
    }
  }
  if (fallback && fallback[0]?.address) return normalizeEmail(fallback[0].address);
  return "";
}

/**
 * Extract a single raw header value from mailparser's `parsed.headerLines`.
 * Public API per mailparser docs: returns Array<{ key: string; line: string }>
 * where `line` is the original "Name: Value" RFC822 line. We strip the leading
 * "Name:" and return the value, or null if absent.
 *
 * This is the robust path. `parsed.headers.get("list-unsubscribe")` returns
 * undefined because mailparser collapses every `list-*` header under a single
 * "list" key with a structured object value — see mailparser src/mail-parser.js.
 */
function extractRawHeader(parsed: any /* ParsedMail */, name: string): string | null {
  const lines = parsed?.headerLines as Array<{ key: string; line: string }> | undefined;
  if (!Array.isArray(lines)) return null;
  const target = name.toLowerCase();
  for (const h of lines) {
    if ((h.key ?? "").toLowerCase() === target) {
      const colon = h.line.indexOf(":");
      return colon >= 0 ? h.line.slice(colon + 1).trim() : h.line;
    }
  }
  return null;
}

export interface GmailNormalizeCtx extends IngestContext {
  userEmails?: string[];
  // See ImapNormalizeCtx.userSentThreads above — same contract: presence of
  // this field signals "production caller, use new rule"; absence preserves
  // the legacy `directlyAddressed` rule for back-compat with replay scripts
  // and existing fixtures-only tests.
  userSentThreads?: Set<string>;
}

export const gmailIngestor: Omit<Ingestor, "normalize"> & {
  normalize(raw: unknown, ctx?: GmailNormalizeCtx): Event[];
  normalizeImap(input: ImapNormalizeInput, ctx?: ImapNormalizeCtx): Event | null;
} = {
  id: "gmail",

  normalize(raw: unknown, ctx?: GmailNormalizeCtx): Event[] {
    if (!raw || typeof raw !== "object") return [];
    const data = raw as GmailDump;
    if (!Array.isArray(data.threads)) return [];
    const isUser = makeIsUser(ctx?.userEmails);
    const events: Event[] = [];
    const sourceFile = ctx?.sourcePath;

    // ── Pass 1 (Opus Critical #2): scan THIS batch for every thread the user
    // has sent in. Combined with the DB-derived snapshot (ctx.userSentThreads)
    // this protects against the within-batch race where the user's email_sent
    // sits later in the file than a reply on the same thread. Two-pass beats
    // the prior "mutate-Set-during-loop" mitigation because it removes
    // dependence on iteration order entirely.
    const sentThreadsInBatch = new Set<string>();
    for (const thread of data.threads) {
      if (!thread || !thread.id || !Array.isArray(thread.messages)) continue;
      for (const m of thread.messages) {
        const sender = m?.sender ? normalizeEmail(m.sender) : "";
        if (sender && isUser(sender)) {
          sentThreadsInBatch.add(thread.id);
          break; // one match per thread is enough
        }
      }
    }
    // Union of DB-derived and batch-derived sets — both are pre-computed once
    // before the classifier loop, so lookups inside the loop are O(1).
    const allUserThreads = new Set<string>([
      ...(ctx?.userSentThreads ?? []),
      ...sentThreadsInBatch,
    ]);
    // Legacy fallback: caller (e.g. scripts/replay.ts, gmail-active-tagging
    // test) did not opt into the new rule by passing userSentThreads. Keep
    // the original "directlyAddressed" classifier so their behavior is
    // unchanged. See GmailNormalizeCtx comment for the contract.
    const useNewRule = ctx?.userSentThreads !== undefined;

    // ── Pass 2: classify and emit.
    for (const thread of data.threads) {
      if (!thread || typeof thread !== "object") continue;
      if (!thread.id || !Array.isArray(thread.messages)) continue;
      const threadId = thread.id;

      for (const m of thread.messages) {
        if (!m || !m.date || !m.sender) continue;
        const ts = Math.floor(new Date(m.date).getTime() / 1000);
        if (!Number.isFinite(ts)) continue;

        const sender = normalizeEmail(m.sender);
        const to = (m.toRecipients ?? []).map(normalizeEmail);
        const cc = (m.ccRecipients ?? []).map(normalizeEmail);
        const sentByUser = isUser(sender);
        const userHasRepliedInThread = allUserThreads.has(threadId);
        const directlyAddressed = to.some(isUser);
        const active = useNewRule
          ? sentByUser || userHasRepliedInThread
          : sentByUser || directlyAddressed;

        // dedup subjects by id — a person may appear as both sender and recipient
        const seen = new Set<string>();
        const subjects: Subject[] = [];
        const push = (s: Subject) => {
          const k = `${s.kind}:${s.id}`;
          if (seen.has(k)) return;
          seen.add(k);
          subjects.push(s);
        };

        push({ id: sender, kind: "person", role: "actor" });
        push({ id: threadId, kind: "thread", role: "container" });
        for (const r of [...to, ...cc]) {
          if (!r) continue;
          push({ id: r, kind: "person", role: "participant" });
        }

        events.push({
          ts,
          source: "gmail",
          type: sentByUser ? "email_sent" : "email_received",
          active,
          payload: {
            message_id: m.id,
            thread_id: threadId,
            sender,
            to,
            cc,
            subject: m.subject ?? "",
            snippet: m.snippet ?? "",
            source_file: sourceFile,
          },
          subjects,
        });
      }
    }
    return events;
  },

  // IMAP path: one message in → one event out (or null if unusable).
  // Accepts both the mailparser result and the imapflow envelope so we can
  // fall back gracefully when simpleParser fails on malformed MIME.
  //
  // Payload shape intentionally mirrors the fixture path (sender = normalized
  // email; to/cc = arrays of normalized emails) so downstream renderers in
  // src/render/timeline.ts and src/replay/service.ts keep working regardless
  // of source path. Display-friendly text variants are preserved in
  // sender_text/to_text/cc_text for UI use.
  normalizeImap(input: ImapNormalizeInput, ctx?: ImapNormalizeCtx): Event | null {
    const parsed = input.parsed ?? null;
    const envelope = input.envelope ?? null;
    if (!parsed && !envelope) return null;

    // Timestamp: parsed.date wins, else envelope.date
    const rawDate = parsed?.date ?? envelope?.date ?? null;
    if (!rawDate) return null;
    const ts = Math.floor(new Date(rawDate).getTime() / 1000);
    if (!Number.isFinite(ts)) return null;

    // Message-ID — required for dedup (see src/db/index.ts:naturalKey)
    const messageId = parsed?.messageId ?? envelope?.messageId ?? null;
    if (!messageId) return null;

    // Thread id — gmail X-GM-THRID via imapflow; else fall back to message_id
    const threadId = input.threadId ?? messageId;

    // Canonical sender email for direction detection + subject graph + payload
    const senderEmail = firstAddress(parsed?.from, envelope?.from);
    if (!senderEmail) return null;

    const toEmails = parsed?.to
      ? extractAddresses(parsed.to)
      : envelopeAddresses(envelope?.to);
    const ccEmails = parsed?.cc
      ? extractAddresses(parsed.cc)
      : envelopeAddresses(envelope?.cc);

    const isUser = makeIsUser(ctx?.userEmails);
    const sentByUser = isUser(senderEmail);
    // Mirrors fixture-path contract: presence of userSentThreads opts into the
    // new rule. IMAP is single-message-per-call, so the within-batch two-pass
    // mitigation doesn't apply here. The within-fetch UID-order race (where
    // userSentThreads is a pre-fetch snapshot and cannot see sents inserted
    // during the same fetch) is a v1 gap — see adapter.ts (Opus Critical #3)
    // and tests/db/retroactive-thread.test.ts it.skip "IMAP race (v1 gap)".
    const useNewRule = ctx?.userSentThreads !== undefined;
    const userHasRepliedInThread = ctx?.userSentThreads?.has(threadId) ?? false;
    const directlyAddressed = toEmails.some(isUser);
    const active = useNewRule
      ? sentByUser || userHasRepliedInThread
      : sentByUser || directlyAddressed;

    // Display-friendly variants (preserve "Name <addr>" text from headers)
    const senderText = firstAddressText(parsed?.from, envelope?.from);
    const toText = addressesText(parsed?.to, envelope?.to);
    const ccText = addressesText(parsed?.cc, envelope?.cc);

    const subject = parsed?.subject ?? envelope?.subject ?? "";
    const snippet = (parsed?.text ?? "").slice(0, 200);

    const seen = new Set<string>();
    const subjects: Subject[] = [];
    const push = (s: Subject) => {
      const k = `${s.kind}:${s.id}`;
      if (seen.has(k)) return;
      seen.add(k);
      subjects.push(s);
    };

    push({ id: senderEmail, kind: "person", role: "actor" });
    push({ id: threadId, kind: "thread", role: "container" });
    for (const r of [...toEmails, ...ccEmails]) {
      if (!r) continue;
      push({ id: r, kind: "person", role: "participant" });
    }

    return {
      ts,
      source: "gmail",
      type: sentByUser ? "email_sent" : "email_received",
      active,
      payload: {
        message_id: messageId,
        thread_id: threadId,
        sender: senderEmail,
        sender_text: senderText,
        to: toEmails,
        to_text: toText,
        cc: ccEmails,
        cc_text: ccText,
        subject,
        snippet,
        // Header signals for spam-filter scoring (RFC 2369/2919/3834)
        list_unsubscribe: extractRawHeader(parsed, "list-unsubscribe"),
        list_id: extractRawHeader(parsed, "list-id"),
        precedence: extractRawHeader(parsed, "precedence"),
        auto_submitted: extractRawHeader(parsed, "auto-submitted"),
      },
      subjects,
    };
  },
};
