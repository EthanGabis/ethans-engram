// JSON-mode Ollama client for the narration of every grain.

import * as http from "node:http";
import { appendFileSync } from "node:fs";
import { URL } from "node:url";
import { ATOM_DEFAULT_MODEL } from "./model";

const DEFAULT_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
// 30 minutes per call: a session prompt of about 25K tokens can take 8 to 12 minutes on a laptop.
// node:http is used because Bun's fetch ends every request after 5 minutes (bun#16682) and has no
// option to change that. Ollama then logs a misleading "500 | 5m0s" for the cancelled request.
const DEFAULT_TIMEOUT_MS = 1_800_000;
// ATOM_DEFAULT_MODEL already applies the env variables and the config (see model.ts).
const RESOLVED_MODEL = ATOM_DEFAULT_MODEL;
// Default context window. Ollama reserves memory for the whole window at once: 262144 pushed part
// of the model onto the CPU and made it many times slower. 32768 is enough for every grain and
// fits on the GPU of a machine with 64 GB.
const DEFAULT_NUM_CTX = 32768;

export interface AtomCallOpts {
  host?: string;
  model?: string;
  timeoutMs?: number;
  /** Hard ceiling on output tokens. Default 4096 (atom grain). Session
   *  narration of 100+ atoms can need 8192-16384 if the model is
   *  enumerating; even a brief session summary on 126 atoms with 5-15
   *  highlight sentences fits in 4096, but giving headroom prevents
   *  truncation when the model defaults to one-per-atom. */
  numPredict?: number;
  /** Context window size. Defaults to 32768 (covers all observed grains
   *  on qwen3:30b-a3b-instruct-2507-q4_K_M with 100% GPU). Raise per-call
   *  if a session legitimately exceeds 32K input tokens — but check
   *  `ollama ps` after to confirm no CPU spillover. */
  numCtx?: number;
  /** TESTING-ONLY: when ENGRAM_NARRATE_TRACE is set, tag this call's trace
   *  line with the lego coord + grain so the dump is navigable. Off by default. */
  traceCtx?: { coord: string; grain: string };
}

export interface AtomCallResult {
  raw: string;
  ms: number;
  loadDurationMs: number;
  evalCount: number;
  promptEvalCount: number;
}

export interface AtomCallTimeout { kind: 'timeout'; elapsedMs: number; }
export interface AtomCallNetworkError { kind: 'network'; message: string; }
export type AtomCallOutcome =
  | { ok: true; result: AtomCallResult }
  | { ok: false; failure: AtomCallTimeout | AtomCallNetworkError };

// =============================================================================
// Prompt changes for qwen3.6
// =============================================================================
// Applied here, so the prompt files stay the same for every model. Three edits in place (actor
// names in parentheses; two in the cluster prompt) and a block of rules at the end of each grain's
// prompt, because qwen3.6 follows the last instructions best. A missing anchor text logs one warning
// and is skipped: an edit of a prompt file must not stop narration.

const Q36_ENVELOPE = `

OUTPUT SHAPE — ABSOLUTE RULE:
Your entire output must be exactly ONE JSON object: it starts with "{" and
ends with "}". A bare string, prose without braces, markdown, or any text
outside the object is INVALID output. Use exactly the keys the NOTE above
specifies for this grain — no other keys, no text before or after the object.`;

const Q36_THREADS_FRAMING = `

HOW TO FIND THE THREADS — walk, don't summarize:
Never decide the thread list from your overall impression of the block — an
impression merges the small efforts into the big ones, and those small
efforts are exactly what gets lost. Instead, walk the ITEMS one by one, in
order. Each item (and each separate effort inside an item) either JOINS an
existing thread or OPENS a new one. It joins only if it continues the SAME
effort — same artifact (file, deck, branch, doc, chat), same goal, same
counterpart. A different artifact or a different counterpart is a different
thread, even when the same person drove both back-to-back, and even when
both live inside one item.
When you finish, re-walk the ITEMS once: every item's work must be visible
in some thread. If an item's work is visible nowhere, your grouping was
wrong — reopen that work as its own thread.`;

const Q36_PLANNED = `

PLANNED IS NOT DONE — ABSOLUTE RULE:
A plan, spec, proposal, estimate, or "would/will" records INTENT. Never
narrate it as done, implemented, or verified, and never present a projected
number as a measured result, unless an item shows the completion evidence
(a commit SHA, a test count, a diff, an artifact). When in doubt, keep the
item's own verb: proposed, outlined, planned, designed, would.`;

const Q36_WEEK_LIFE = `

A WEEK IS A LIFE, NOT A CHANGELOG — if the period's items carry personal
threads (people, family, conversations, events outside work), name the
strongest in a closing clause. Work volume never erases them: a week that
was mostly work still ends with the life that happened in it. If the items
truly hold no personal thread, close on the week's arc as usual.`;

const Q36_DAY_ARC = `

SELECT, DON'T COVER — at THIS grain only, the rule "name each distinct
thread once — don't drop one" is SUSPENDED: every thread is already
preserved in full in the clusters beneath this summary, so dropping is SAFE
here, and SELECTION is the job. Write the day's DEFINING arcs — the handful
a person would actually tell a friend — and fold everything else into one
brief gesture at the breadth ("…among many smaller fixes to <area>") rather
than naming each item. Steps of one effort merge into that effort's arc:
"<did step-1>, then <did step-2>, then <did step-3>…" is a changelog, not a
day. Life threads (people, family, plans) stay in the answer as usual.

IDENTIFIERS LIVE AT THEIR ALTITUDE — PRESERVE SPECIFIC IDENTIFIERS applies
to the arcs you KEEP, at the arc's own level: the people, the branch, the
final commit or end-state number that says where the arc landed. When ONE
effort spans many items as phases, rounds, or iterations, do NOT carry each
phase's own commits, counts, and file paths — those are step-identifiers,
already preserved in the clusters beneath this summary. DROPPING an
identifier is not inventing; folding phases into their arc is compression,
not abstraction.
BAD:  one sentence per phase, each with its own commit and count.
GOOD: one sentence naming the effort, its span, and where it landed.`;

const q36WarnedAnchors = new Set<string>();
function q36Replace(s: string, from: string, to: string, label: string): string {
  if (!s.includes(from)) {
    if (!q36WarnedAnchors.has(label)) {
      q36WarnedAnchors.add(label);
      console.error(`[qwen36-prompts] anchor '${label}' not found — prompt file drifted; edit skipped`);
    }
    return s;
  }
  return s.replace(from, to);
}

export function applyQwen36PromptPatch(system: string, grain?: string): string {
  // B3 — model-name actor without the input's parens (all grains; BASE text)
  system = q36Replace(
    system,
    "name as the actor (verbatim, in parens, lowercase).",
    "name as the actor (verbatim, lowercase, WITHOUT the wrapping\n" +
      "  parentheses — write `opus-4-7 did X`, never `(opus-4-7) did X`; the\n" +
      "  parens are input formatting, not part of the name).",
    "B3-actor-parens",
  );
  if (grain === "session") {
    // Every thread sentence has to name its actor. The rule stands here because the model ignored it
    // as an extra bullet at the end.
    system = q36Replace(
      system,
      "(2) For EACH thread write ONE complete sentence: its key anchor (a file,\n" +
        "    name, number, SHA, or quoted phrase) and where the thread ENDED.",
      "(2) For EACH thread write ONE complete sentence naming WHO drove it (the\n" +
        "    journal-keeper, an agent, a contact — carried per ACTORS), its key\n" +
        "    anchor (a file, name, number, SHA, or quoted phrase), and where the\n" +
        "    thread ENDED. A sentence that names no actor is INVALID — never open\n" +
        "    an element with a bare verb (\"seeded…\", \"added…\", \"committed…\").",
      "C1-actor-required",
    );
    // C1b — the actor-less example element the model imitates
    system = q36Replace(
      system,
      `"<effort-3> ran from <referent-3> to <decision-1>."`,
      `"<actor-a> ran <effort-3> from <referent-3> to <decision-1>."`,
      "C1b-example-actor",
    );
    return system + Q36_ENVELOPE + Q36_THREADS_FRAMING + Q36_PLANNED;
  }
  if (grain === "week") {
    return system + Q36_ENVELOPE + Q36_PLANNED + Q36_WEEK_LIFE;
  }
  if (grain === "day") {
    return system + Q36_ENVELOPE + Q36_PLANNED + Q36_DAY_ARC;
  }
  // atom (and any unknown grain): envelope only — the atom NOTE already
  // carries INSTRUCTION-vs-DONE + SELF-REPORT-vs-VERIFIED.
  return system + Q36_ENVELOPE;
}

export async function callOllamaForAtom(
  system: string,
  user: string,
  opts: AtomCallOpts = {},
): Promise<AtomCallOutcome> {
  // The prompt changes follow the model: they apply to every qwen3.6 variant, or to any model with
  // ENGRAM_QWEN36_PROMPTS=1. Another model gets the unchanged prompts.
  const effectiveModel = opts.model ?? RESOLVED_MODEL;
  if (process.env.ENGRAM_QWEN36_PROMPTS === "1" || effectiveModel.startsWith("qwen3.6")) {
    system = applyQwen36PromptPatch(system, opts.traceCtx?.grain);
  }
  // Hebrew acronyms (ש"ח, ארה"ב, צה"ל) are typed with an ASCII double quote, which is also the JSON string
  // delimiter: the model stops at the token or returns JSON that does not parse. Neither `format:"json"`
  // nor a strict schema prevents it. So replace the quote (raw, or escaped as `\"` by atom-render's
  // clean()) with the real gershayim ״ (U+05F4) in the prompt of every grain. Only
  // `[hebrew]"[hebrew]` matches, so a quotation mark around a Hebrew phrase stays. The stored events do
  // not change.
  user = user.replace(/([א-ת])\\?"([א-ת])/g, "$1״$2");
  const host = opts.host ?? DEFAULT_HOST;
  const model = opts.model ?? RESOLVED_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 4096 tokens cut long outputs off in the middle of the JSON. More than 8192 would invite the
  // model to write more than it needs.
  const numPredict = opts.numPredict ?? 8192;
  const numCtx = opts.numCtx ?? DEFAULT_NUM_CTX;

  const bodyJson = JSON.stringify({
    model,
    // stream:true so Ollama emits NDJSON chunks. Required so we can detect
    // and process tokens as they arrive; without it Ollama buffers the full
    // response server-side, which (combined with Bun's 5min fetch ceiling)
    // made large prompts unworkable. With node:http there is no client-side
    // deadline, but we still stream for memory + responsiveness.
    stream: true,
    keep_alive: "10m",
    format: "json",
    think: false,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    options: {
      temperature: 0,
      // Ollama allocates the cache for the whole window at once, and 262144 pushed the model partly to
      // the CPU. 32K is enough for every grain (atom ~5K, day ~10K, session up to ~30K). A caller can
      // raise it with opts.numCtx.
      num_ctx: numCtx,
      num_predict: numPredict,
      repeat_penalty: 1.1,
      repeat_last_n: 512,
    },
  });
  const bodyBytes = Buffer.byteLength(bodyJson);
  const parsed = new URL("/api/chat", host);
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let raw = "";
  let evalCount = 0;
  let promptEvalCount = 0;
  let loadDurationNs = 0;
  let buffer = "";

  const consumeLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let data: {
      message?: { content?: string };
      done?: boolean;
      eval_count?: number;
      prompt_eval_count?: number;
      load_duration?: number;
    };
    try {
      data = JSON.parse(trimmed);
    } catch {
      return; // ignore malformed chunk (defensive — Ollama emits clean NDJSON)
    }
    if (data.message?.content) raw += data.message.content;
    if (data.done) {
      evalCount = data.eval_count ?? evalCount;
      promptEvalCount = data.prompt_eval_count ?? promptEvalCount;
      loadDurationNs = data.load_duration ?? loadDurationNs;
    }
  };

  return new Promise<AtomCallOutcome>((resolve) => {
    // settleOnce + explicit signal listener: node:http's abort handling
    // doesn't reliably emit "error" on req/res in Bun's implementation —
    // the abort signal can fire and our handlers might not see it. We
    // guarantee resolution by (a) listening to the signal directly to
    // force-destroy the request and resolve as timeout, and (b) making
    // every resolve path idempotent via settled flag.
    let settled = false;
    const finish = (outcome: AtomCallOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // TESTING-ONLY narration trace (ENGRAM_NARRATE_TRACE). Best-effort,
      // write-only; must never break narration. One NDJSON line per call:
      // the literal prompt (system+user) + raw output + coord/grain.
      if (process.env.ENGRAM_NARRATE_TRACE) {
        try {
          appendFileSync(process.env.ENGRAM_NARRATE_TRACE, JSON.stringify({
            ts: Math.floor(Date.now() / 1000),
            coord: opts.traceCtx?.coord ?? null,
            grain: opts.traceCtx?.grain ?? null,
            ok: outcome.ok,
            ms: Date.now() - start,
            system,
            user,
            output: outcome.ok ? outcome.result.raw : "",
            failure: outcome.ok ? undefined : outcome.failure,
          }) + "\n");
        } catch { /* trace is best-effort; never break narration */ }
      }
      resolve(outcome);
    };
    const settleErr = (err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code;
      const isTimeout =
        code === "ABORT_ERR" ||
        code === "ERR_ABORTED" ||
        msg.includes("aborted") ||
        msg.includes("AbortError");
      if (isTimeout) finish({ ok: false, failure: { kind: "timeout", elapsedMs: Date.now() - start } });
      else finish({ ok: false, failure: { kind: "network", message: msg } });
    };

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 11434,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": bodyBytes.toString(),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errBody = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => { errBody += chunk; });
          res.on("end", () => {
            finish({ ok: false, failure: { kind: "network", message: `ollama ${res.statusCode}: ${errBody}` } });
          });
          res.on("error", (err) => settleErr(err));
          return;
        }

        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let nlIdx: number;
          while ((nlIdx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            consumeLine(line);
          }
        });
        res.on("end", () => {
          if (buffer.length > 0) consumeLine(buffer);
          finish({
            ok: true,
            result: {
              raw,
              ms: Date.now() - start,
              loadDurationMs: Math.round(loadDurationNs / 1e6),
              evalCount,
              promptEvalCount,
            },
          });
        });
        res.on("error", (err) => settleErr(err));
        res.on("aborted", () => settleErr(new Error("response aborted")));
        res.on("close", () => {
          // 'close' fires after end normally; only timeout-style if no end seen
          if (!settled) settleErr(new Error("response closed without end"));
        });
      },
    );

    req.on("error", (err) => settleErr(err));
    // NOTE: We do NOT listen for req.on("close") here. Bun's node:http
    // emits req close as soon as the request body finishes uploading,
    // which is BEFORE the response body finishes streaming (the response
    // arrives over many seconds). In standard Node, close fires after the
    // connection terminates, but Bun's semantics differ. Trust res.on("end")
    // as the success signal; network errors land via req.on("error") and
    // timeouts land via our explicit AbortSignal handler below.
    // Belt-and-suspenders: disable any default socket idle timeout.
    req.setTimeout(0);
    req.on("socket", (sock) => {
      sock.setKeepAlive(true, 60_000);
      sock.setTimeout(0);
    });

    // Explicit AbortSignal handler — guaranteed to fire when timer pops,
    // even if node:http's signal integration is flaky. Order matters:
    // finish() FIRST (sets settled=true), then req.destroy(). Otherwise
    // req.destroy() synchronously fires req.on("close"), which would call
    // settleErr → finish(network) and win the race.
    const onAbort = (): void => {
      finish({ ok: false, failure: { kind: "timeout", elapsedMs: Date.now() - start } });
      try { req.destroy(); } catch { /* ignore */ }
    };
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });

    req.write(bodyJson);
    req.end();
  });
}

// Grain-agnostic alias. New code (session/day/week grain callers) imports
// callOllamaForGrain; existing callers of callOllamaForAtom keep working.
export { callOllamaForAtom as callOllamaForGrain };
