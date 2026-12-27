// Source-aware ITEMS rendering for the atom narrator prompt.
//
// Each member event of an atom is rendered as a numbered ITEM line:
//   #N HH:MM (daypart) — <source-aware actor>: "<content>"
//
// The `#N` marker has the same form as the cite the model must return, so the model only has to
// copy it. It has no brackets, because a model in JSON mode can confuse them with an array.
//
// The scope is shown when a person can read it (a Gmail subject) and left out when not (a Claude
// session id) or when there is none (git, calendar, agent).
//
// Actor labels:
//   - user_said → "User said: ..."
//   - agent_said → "Agent replied: ..." or the [model] form
//   - email_sent → "User emailed <to> about ..."
//
// "User" becomes the user's name when the context has an identity (see userLabel).

import { fmtLocalHM, getTZ } from "../clock";
import type { Event, UserIdentity } from "../types";
import { parseTeammateMessage } from "../events/claude-noise";
import { redactSecrets, stripTrackingUrls } from "../render/redact";

function daypart(ts: number): string {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: getTZ(), hour: "2-digit", hour12: false });
  const parts = fmt.formatToParts(new Date(ts * 1000));
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "00";
  const hour = parseInt(hourStr, 10);
  if (hour >= 0 && hour < 6) return "early morning";
  if (hour >= 6 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 22) return "evening";
  return "night";
}

function tsPart(ts: number): string {
  // Bare time + daypart, between the `#N` marker and the dash.
  return `${fmtLocalHM(ts)} (${daypart(ts)})`;
}

// Escape cite-like patterns in source event text. Without this, when the
// source text contains `#1`, `#42`, or cite-list shapes like `(#2,4,5,6,7,8)`
// (GitHub issue refs, Jira tickets, quoted narrator output, etc.), the LLM
// mistakes them for OUTPUT cite numbers and emits them as cite-block entries
// — failing inline_cite_range validation when the source N exceeds the
// atom's itemCount.
//
// Solution: REPLACE numeric content with sequential letter tokens during
// rendering (`‹ref-A›`, `‹ref-B›`, ...). The model can't pattern-match
// letters as cite numbers. After narration succeeds, the post-process
// `unescapeCiteRefs` restores the original `#N` patterns in the final
// content/summary so the persisted narration reads naturally to humans.
//
// Wrapping alone (`‹#1›`) wasn't enough — the LLM still saw the numbers
// inside the brackets and cargo-culted them. Number-stripping is necessary;
// reverse-mapping at the end keeps the user-visible output readable.
//
// Module-level escape context is set by renderAtomItemsWithMap (scoped to
// one render call). When no context is active, fall back to bracket-only
// wrapping (`‹#N›`) — preserves info for callers who don't unescape.
type CiteRefContext = { counter: number; map: Map<string, string> };
let activeCiteRefContext: CiteRefContext | null = null;

function escapeCiteRefs(s: string): string {
  return s.replace(/(?<!\w)#\d+(?:\s*,\s*\d+)*/g, (m) => {
    if (!activeCiteRefContext) {
      // No context = no reverse map = safe fallback: wrap but keep number visible
      return `‹${m}›`;
    }
    activeCiteRefContext.counter++;
    const letter = counterToLetters(activeCiteRefContext.counter);
    activeCiteRefContext.map.set(letter, m);
    return `‹ref-${letter}›`;
  });
}

function counterToLetters(n: number): string {
  // 1 → A, 2 → B, ..., 26 → Z, 27 → AA, 28 → AB, ...
  let s = "";
  while (n > 0) {
    n--;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

/**
 * Remove the leading `#N ` marker from each line of rendered ITEMS. The markers are for the
 * model; the atom body is stored without a model pass, so they do not belong in it. Only a
 * leading `#<digits><space>` is removed; a `#42` inside a line stays.
 */
export function stripCiteMarkers(s: string): string {
  return s
    .split("\n")
    .map((line) => line.replace(/^#\d+ /, ""))
    .join("\n");
}

/** Reverse-map letter-token escapes back to their original `#N` form.
 *  Apply to narrator output (content + summary) after LLM call returns,
 *  using the citeRefMap returned by renderAtomItemsWithMap. */
export function unescapeCiteRefs(s: string, map: Map<string, string>): string {
  if (map.size === 0) return s;
  return s.replace(/‹ref-([A-Z]+)›/g, (full, letter) => {
    const original = map.get(letter);
    return original !== undefined ? original : full;
  });
}

function clean(s: string): string {
  // 1. Scrub shape-based PII (phone) + strip tracking URLs to their domain
  //    BEFORE the LLM sees them. Run on the raw source text first so the shapes
  //    are unambiguous; later steps may alter spacing/quoting.
  // 2. Collapse whitespace, escape quotes.
  // 3. Escape source-content cite refs (so the LLM doesn't reuse them as output cites).
  return escapeCiteRefs(stripTrackingUrls(redactSecrets(s)).replace(/\s+/g, " ").trim().replace(/"/g, '\\"'));
}

function trim(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

export interface AtomRenderContext {
  /**
   * The user's identity. The atom body is stored without a model pass, so the renderer itself
   * replaces the label "User" with the display name. Without an identity (first start, tests)
   * the label stays "User".
   */
  user?: UserIdentity;
}

/**
 * The label for the user's own turns: the display name (name ?? email), or "User" without an
 * identity.
 */
function userLabel(ctx: AtomRenderContext): string {
  return ctx.user ? (ctx.user.primary.name ?? ctx.user.primary.email) : "User";
}

// Messages between Claude Code subagents arrive wrapped with the sender's teammate_id, in whichever
// session recorded them. The user is not part of that conversation.
//
// They render as "Subagent [X] sent in the agent team: \"...\"", so the model does not take the user
// for the author, and does not take "you" in the text for the user. src/events/claude-noise.ts
// parses the wrapper.

// Claude messages are plain prose: normalize.ts removes tool calls, tool results, thinking and
// attachments. Every content field has the same cap, NOTE_TEXT_CAP (env ENGRAM_NOTE_CAP, default
// 8000), because a shorter one cuts off text that a later question asks for. MAX_ATOM_PAYLOAD limits
// the whole atom. Short metadata fields (title, location, platform, recurrence) keep their own caps.
// fields (title/location/platform/recur) keep their caps — they're not answer content.
const NOTE_TEXT_CAP = Number(process.env.ENGRAM_NOTE_CAP) || 8000;
const CLAUDE_BODY_MAX = NOTE_TEXT_CAP;
function renderClaude(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const text = String(p.text ?? "");
  if (e.type === "user_said") {
    const tm = parseTeammateMessage(text);
    if (tm) {
      return `Subagent [${tm.teammateId}] sent in the agent team: "${trim(clean(tm.body), CLAUDE_BODY_MAX)}"`;
    }
    // `! <cmd>` in Claude Code means that the user ran the command. Say so and remove the bang.
    // Otherwise it looks the same as a command that the agent only suggested, and the model
    // credits the user with the agent's suggestion.
    const bang = text.trimStart().match(/^!\s+([\s\S]+)$/);
    if (bang) {
      return `${userLabel(ctx)} ran the shell command: "${trim(clean(bang[1]!), CLAUDE_BODY_MAX)}"`;
    }
    return `[user] ${userLabel(ctx)} said: "${trim(clean(text), CLAUDE_BODY_MAX)}"`;
  }
  if (e.type === "agent_said") {
    const model = p.model ? `(${String(p.model).replace("claude-", "")})` : "(agent)";
    // [assistant] tag: this is the AI's REPLY/advice, NOT a recorded fact about what the user did
    // — the reader was answering with the assistant's suggestion instead of the user's actual action.
    return `[assistant] ${model} replied: "${trim(clean(text), CLAUDE_BODY_MAX)}"`;
  }
  return `${e.type}`;
}

// Matches senders that are automated security/notification systems — these are
// the only ones where a standalone digit sequence is a 2FA/OTP code rather than
// a legitimate content number (status code 200, PR #42, etc.).
const SECURITY_SENDER_RE = /noreply|no-reply|no_reply|account-security|notifications-/i;

// Standalone 4-8 digit token in the snippet — the typical shape of a one-time code.
// Anchored by word boundaries so it doesn't match within longer numbers like
// account IDs. Only applied when sender matches SECURITY_SENDER_RE.
const OTP_DIGIT_RE = /\b\d{4,8}\b/g;

function renderGmail(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const subject = trim(clean(String(p.subject ?? "")), NOTE_TEXT_CAP);
  const sender = String(p.sender ?? "");
  const toList = (Array.isArray(p.to) ? p.to as string[] : []).join(", ");

  // Sender-gated 2FA scrub: only automated security senders get OTP tokens
  // replaced. Normal emails with "status code 200" etc. pass through untouched.
  const rawSnippet = String(p.snippet ?? "");
  const isSecuritySender = SECURITY_SENDER_RE.test(sender);
  const scrubbed2FA = isSecuritySender
    ? rawSnippet.replace(OTP_DIGIT_RE, "a verification code")
    : rawSnippet;
  const snippet = trim(clean(scrubbed2FA), NOTE_TEXT_CAP);

  if (e.type === "email_sent") {
    return `[email SENT by ${userLabel(ctx)} to ${toList || "(no recipient)"}] ${userLabel(ctx)} emailed ${toList || "(no recipient)"} about "${subject}"${snippet ? ': "' + snippet + '"' : ''}`;
  }
  return `[email RECEIVED from ${sender}] ${sender} emailed about "${subject}"${snippet ? ': "' + snippet + '"' : ''}`;
}

function renderGit(e: Event, _ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const author = String(p.author_name ?? p.author_email ?? "unknown");
  const msg = trim(clean(String(p.message ?? "")), NOTE_TEXT_CAP);
  return `git commit by ${author}: "${msg}"`;
}

// FREQ=WEEKLY;BYDAY=WE,FR;UNTIL=20300331T190000 → "repeats weekly on Wed, Fri until 2030-03-31"
function humanizeRrule(rrule: string): string {
  const get = (k: string) => (rrule.match(new RegExp(`${k}=([^;]+)`)) ?? [])[1] ?? "";
  const freq = get("FREQ").toLowerCase();
  if (!freq) return "";
  const dayMap: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
  const days = get("BYDAY").split(",").map((d) => dayMap[d.trim()] ?? d.trim()).filter(Boolean).join(", ");
  const until = get("UNTIL").slice(0, 8).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3");
  return `repeats ${freq}${days ? ` on ${days}` : ""}${until ? ` until ${until}` : ""}`;
}

function renderCalendar(e: Event, _ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const title = trim(clean(String(p.title ?? "")), 120);
  // PASSIVE verb on purpose ("was scheduled", not "attended") — a calendar entry is a
  // SCHEDULE, not attendance evidence (Decision O1). Now also surfaces the event's real
  // time (`start_time`, vs `datetime` = when it was created), location, recurrence + description.
  const when = p.start_time ? ` for ${trim(clean(String(p.start_time)), 40)}` : "";
  const loc = p.location ? ` at ${trim(clean(String(p.location)), 80)}` : "";
  const recur = p.rrule ? humanizeRrule(String(p.rrule)) : "";
  const recurStr = recur ? ` (${recur})` : "";
  const desc = p.description ? `: ${trim(clean(String(p.description)), NOTE_TEXT_CAP)}` : "";
  return `A calendar event titled "${title}"${when}${loc} was scheduled${recurStr}${desc}`;
}

function renderAgent(e: Event, _ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const text = trim(clean(String(p.text ?? "")), NOTE_TEXT_CAP);
  switch (e.type) {
    case "note_observation": return `(Engram observation) "${text}"`;
    case "note_decision":    return `(Engram decision) "${text}"`;
    case "note_report":      return `(Engram report) "${text}"`;
    case "agent_read":       return `(Engram read) "${text}"`;
    default:
      if (e.type.startsWith("note_")) return `(Engram ${e.type.slice(5)}) "${text}"`;
      return `(Engram event)`;
  }
}

// --- Phone and device sources. No connector produces them; they come from imported data sets (the
// LifeBench benchmark). Each names its own channel, so an SMS is "texted" and a push is a
// "notification". They use the same helpers and the same cap as the other sources, because text
// that is cut here never reaches a summary.

// Relation tag from the corpus's own contacts app (payload.relation, stamped at
// costume time): "Li Xiuying (mother) texted…". WHO someone is rides on every
// line — the narrator never has to guess a counterparty's role.
const relTag = (p: Record<string, unknown>) =>
  p.relation ? ` (${clean(String(p.relation)).toLowerCase()})` : "";

function renderSms(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const body = trim(clean(String(p.body ?? p.text ?? "")), NOTE_TEXT_CAP);
  const contact = String(p.sender_name ?? "a contact") + relTag(p);
  if (e.type === "sms_sent") return `${userLabel(ctx)} texted ${contact}: "${body}"`;
  return `${contact} texted: "${body}"`;
}

function renderCall(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const contact = String(p.contact ?? "a contact") + relTag(p);
  const mins = p.minutes != null ? `, ${String(p.minutes)} min` : "";
  const result = p.result ? `, ${String(p.result).toLowerCase()}` : "";
  const platform = p.platform ? trim(clean(String(p.platform)), NOTE_TEXT_CAP) : "phone";
  const content = p.content ? `: "${trim(clean(String(p.content)), NOTE_TEXT_CAP)}"` : "";
  const head = e.type === "call_outgoing" ? `${userLabel(ctx)} called ${contact}` : `${contact} called ${userLabel(ctx)}`;
  return `${head} (${platform}${mins}${result})${content}`;
}

function renderPush(e: Event, _ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const app = String(p.app ?? "an app");
  const title = trim(clean(String(p.title ?? "")), NOTE_TEXT_CAP);
  const text = trim(clean(String(p.text ?? "")), NOTE_TEXT_CAP);
  return `Notification from ${app}: "${title}"${text ? ` — ${text}` : ""}`;
}

function renderPhoto(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const caption = trim(clean(String(p.caption ?? p.text ?? "")), NOTE_TEXT_CAP);
  const loc = p.location ? ` (at ${trim(clean(String(p.location)), NOTE_TEXT_CAP)})` : "";
  const faces = Array.isArray(p.faces) && p.faces.length ? ` showing ${(p.faces as unknown[]).map((f) => clean(String(f))).join(", ")}` : "";
  const name = p.name ? ` — ${trim(clean(String(p.name)), NOTE_TEXT_CAP)}` : "";
  const tags = Array.isArray(p.tags) && p.tags.length ? ` [${(p.tags as unknown[]).slice(0, 6).map((t) => clean(String(t))).join(", ")}]` : "";
  return `${userLabel(ctx)} took a photo${loc}${faces}: "${caption}"${name}${tags}`;
}

function renderNote(e: Event, ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  const title = trim(clean(String(p.title ?? "")), NOTE_TEXT_CAP);
  const text = trim(clean(String(p.text ?? "")), NOTE_TEXT_CAP);
  return `${userLabel(ctx)} wrote a note "${title}": "${text}"`;
}

function renderHealth(e: Event, _ctx: AtomRenderContext): string {
  const p = e.payload as Record<string, unknown>;
  // Some events carry { text }, others structured { metrics }.
  if (p.text || p.summary) return `Health log: ${trim(clean(String(p.text ?? p.summary)), NOTE_TEXT_CAP)}`;
  const m = (p.metrics ?? {}) as Record<string, string>;
  const order: [string, (v: string) => string][] = [
    ["steps", (v) => v], ["distance", (v) => v], ["active_calories", (v) => `${v} burned`],
    ["sleep", (v) => `slept ${v}${m.sleep_score ? ` (score ${m.sleep_score})` : ""}`],
    ["resting_hr", (v) => `resting HR ${v}`], ["avg_hr", (v) => `avg HR ${v}`],
    ["weight", (v) => `weight ${v}`], ["glucose", (v) => `glucose ${v}`],
    ["stress", (v) => `stress ${v}`], ["temp", (v) => `temp ${v}`],
    ["calories_intake", (v) => `ate ${v}`], ["workouts", (v) => v],
  ];
  const parts = order.filter(([k]) => m[k]).map(([k, f]) => f(clean(String(m[k]))));
  return parts.length ? `Health log: ${parts.join(", ")}` : "Health log: (no metrics)";
}

const RENDERERS: Record<string, (e: Event, ctx: AtomRenderContext) => string> = {
  claude:   renderClaude,
  gmail:    renderGmail,
  git:      renderGit,
  calendar: renderCalendar,
  agent:    renderAgent,
  // life-modalities (additive; never present in production data)
  sms:      renderSms,
  call:     renderCall,
  push:     renderPush,
  photo:    renderPhoto,
  note:     renderNote,
  health:   renderHealth,
};

/** Render an atom's events as a numbered ITEMS block (one #N line per event).
 *  Pure / synchronous — no translation, no I/O. Used by tests and any path
 *  that doesn't need cite-ref unescape support (caller doesn't care if
 *  source `#N` patterns leak into narrator output as bare brackets).
 */
export function renderAtomItems(events: Event[], ctx: AtomRenderContext): string {
  const lines: string[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    const r = RENDERERS[e.source];
    if (!r) throw new Error(`renderAtomItems: no renderer for source '${e.source}'`);
    lines.push(`#${i + 1} ${tsPart(e.ts)} — ${r(e, ctx)}`);
  }
  return lines.join("\n");
}

/** Render with reversible cite-ref escape. Returns the rendered text PLUS
 *  a map of letter-token → original `#N` pattern. Caller MUST apply
 *  `unescapeCiteRefs(narratorOutput, citeRefMap)` to the narrator's output
 *  content/summary before persisting, otherwise the persisted text will
 *  contain unreadable `‹ref-A›` tokens instead of the original `#N` refs. */
export function renderAtomItemsWithMap(
  events: Event[],
  ctx: AtomRenderContext,
): { text: string; citeRefMap: Map<string, string> } {
  const refMap = new Map<string, string>();
  activeCiteRefContext = { counter: 0, map: refMap };
  try {
    const text = renderAtomItems(events, ctx);
    return { text, citeRefMap: refMap };
  } finally {
    activeCiteRefContext = null;
  }
}
