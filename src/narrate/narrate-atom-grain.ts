// Atom narrator. Stores its result in the legos table (grain='atom'). A failure leaves no row, so
// the next cycle tries again.
//
// The body (`content`) is rendered by code from the events. The model writes only the one-line
// headline (`summary`, checked by `validateHeadline`). Because no model reads the body again:
//   1. the renderer itself replaces "User" with the user's name (atom-render.ts userLabel);
//   2. the leading `#N ` markers are removed before the body is stored (stripCiteMarkers).

import type { Database } from "bun:sqlite";
import type { Atom, Event, Lego, Subject } from "../types";
import { ATOM_SYSTEM_PROMPT, buildAtomUserPrompt } from "./atom-prompt";
import { renderAtomItemsWithMap, unescapeCiteRefs, stripCiteMarkers, type AtomRenderContext } from "./atom-render";
import { parseStrictJson, validateHeadline, buildRetryFeedback, validateScriptNovelty, validateExampleEcho, type ValidationFailure } from "./validate";
import { sanitizeNarration } from "./script-sanitize";
import { callOllamaForAtom } from "./ollama-json";
import { upsertLego } from "../db";
import { unionSubjects } from "../context/prior";
import { priorSiblingHeadline } from "./prior-sibling";

const MAX_RETRIES = 3;

export interface NarrateAtomGrainOpts {
  user?: import("../types").UserIdentity;
  model?: string;
  host?: string;
  callOllamaOverride?: typeof callOllamaForAtom;
  maxRetries?: number;
  /**
   * The headline of the previous moment, so the model can resolve "the fix" or "it". When
   * omitted, it is read from the DB (the previous done atom of the same source and scope within
   * PRIOR_CONTEXT_MAX_GAP_SEC). Pass "" for no context.
   */
  context?: string;
}

export interface NarrateAtomGrainResult {
  ok: boolean;
  summary?: string;
  content?: string;
  attempts: number;
  failureKind?: ValidationFailure["kind"] | "timeout" | "conn_refused" | "network" | "resolve_cites" | "no_events" | "oversize_payload";
  /** Raw error message from the failure, when available. */
  failureMessage?: string;
  /** Caller should mark the atom 'failed' immediately without retrying.
   *  Set on conditions that can never succeed regardless of retry:
   *  no events, payload exceeds context window, etc. */
  permanent?: boolean;
}

// An atom above this size does not fit into the 32K-token context window next to the prompt.
// 50K characters are about 12-14K tokens. Without the check, a pasted log is retried until the
// retries run out, and each try takes minutes.
const MAX_ATOM_PAYLOAD_CHARS = 50_000;

export async function narrateAtomGrain(
  db: Database,
  atom: Atom,
  events: Event[],
  opts: NarrateAtomGrainOpts = {},
): Promise<NarrateAtomGrainResult> {
  if (atom.state !== "closed") {
    throw new Error(`narrateAtomGrain: atom ${atom.coord} not closed (state=${atom.state})`);
  }
  if (events.length === 0) {
    // Permanent failure: zero events on an atom is a data condition (likely
    // all events filtered or deleted) that retrying cannot fix.
    return {
      ok: false,
      attempts: 0,
      failureKind: "no_events",
      failureMessage: `atom ${atom.coord} has no events`,
      permanent: true,
    };
  }
  // Permanent failure: total event payload exceeds the model's effective
  // context window after prompt overhead. Detected before any LLM call to
  // avoid the retry loop that otherwise burns ~30min per attempt.
  const totalPayloadChars = events.reduce((sum, e) => {
    try { return sum + JSON.stringify(e.payload).length; } catch { return sum; }
  }, 0);
  if (totalPayloadChars > MAX_ATOM_PAYLOAD_CHARS) {
    return {
      ok: false,
      attempts: 0,
      failureKind: "oversize_payload",
      failureMessage: `atom ${atom.coord} payload ${totalPayloadChars}c exceeds ${MAX_ATOM_PAYLOAD_CHARS}c limit (would not fit context window)`,
      permanent: true,
    };
  }

  const call = opts.callOllamaOverride ?? callOllamaForAtom;
  const maxRetries = opts.maxRetries ?? MAX_RETRIES;
  const renderCtx: AtomRenderContext = {
    user: opts.user,
  };
  const { text: items, citeRefMap } = renderAtomItemsWithMap(events, renderCtx);

  // Give the model the previous moment of this conversation (same source and scope_key, within the
  // time limit), so it can resolve back-references. Only for atoms: a cluster or a day mixes the
  // earlier events into its own. A caller can pass an explicit `context` instead. The base prompt
  // limits how the model may use it.
  const context =
    opts.context ??
    priorSiblingHeadline(db, {
      source: atom.source,
      scopeKey: atom.scope_key,
      beforeTs: atom.start_ts,
    });
  const baseUserPrompt = buildAtomUserPrompt({ user: opts.user, items, context });

  // The body does not depend on the model. Build it once from the rendered items:
  //   1. unescapeCiteRefs — turn `‹ref-A›` back into the `#N` that was in the source text.
  //   2. stripCiteMarkers — remove the leading `#N ` markers.
  //   3. sanitizeNarration — correct Cyrillic letters that look like Hebrew ones.
  const renderedBody = stripCiteMarkers(unescapeCiteRefs(items, citeRefMap));
  const body = sanitizeNarration(renderedBody, []).summary;

  let attempts = 0;
  let userPrompt = baseUserPrompt;

  while (attempts <= maxRetries) {
    const outcome = await call(ATOM_SYSTEM_PROMPT, userPrompt, {
      model: opts.model,
      host: opts.host,
      traceCtx: { coord: atom.coord, grain: "atom" },
    });

    if (!outcome.ok) {
      // Pass through the real failure kind rather than collapsing all non-timeout
      // network errors to "conn_refused". Callers can now distinguish timeout,
      // network, etc. for metrics/alerting.
      const f = outcome.failure;
      return {
        ok: false,
        attempts,
        failureKind: f.kind as NarrateAtomGrainResult["failureKind"],
        failureMessage: "message" in f ? f.message : undefined,
      };
    }

    attempts++;

    const parsed = parseStrictJson(outcome.result.raw, { grain: 'atom' });
    if (!parsed.ok) {
      if (attempts <= maxRetries) {
        userPrompt = baseUserPrompt + buildRetryFeedback(parsed.failure);
        continue;
      }
      return { ok: false, attempts, failureKind: parsed.failure.kind };
    }

    // Check the headline: a non-empty summary, and a cite in range if there is one.
    const headlineOk = validateHeadline(parsed.narration, events.length);
    if (!headlineOk.ok) {
      if (attempts <= maxRetries) {
        userPrompt = baseUserPrompt + buildRetryFeedback(headlineOk.failure);
        continue;
      }
      return { ok: false, attempts, failureKind: headlineOk.failure.kind };
    }

    // Atoms only: find non-Latin letters that are not in the source, such as 未开始. Letters that
    // were copied from the source are fine. After MAX_RETRIES the text is accepted.
    const noveltySource = items + '\n' + (context || '');
    const noveltyOk = validateScriptNovelty(parsed.narration.summary, noveltySource);
    if (!noveltyOk.ok) {
      if (attempts <= maxRetries) {
        userPrompt = baseUserPrompt +
          `You wrote the characters '${noveltyOk.offending}', which do not appear in the source. ` +
          `Copy non-Latin text only when it is in the items — never generate it. ` +
          `Use English for anything you cannot copy from the source.`;
        continue;
      }
      // After MAX_RETRIES: accept the imperfect headline rather than leaving
      // the lego dirty — a slightly-off atom is better than a permanently-failed one.
    }

    // Reject a headline that copies the placeholders of the prompt's example ("<actor-a> …").
    // A placeholder that is in the source is fine. After MAX_RETRIES the text is accepted.
    const echoOk = validateExampleEcho(parsed.narration.summary, noveltySource);
    if (!echoOk.ok) {
      if (attempts <= maxRetries) {
        userPrompt = baseUserPrompt + buildRetryFeedback(echoOk.failure);
        continue;
      }
    }

    // Restore source-cite escapes in the headline, then sanitize. The body is
    // already finished (deterministic, computed above).
    const headline = unescapeCiteRefs(parsed.narration.summary, citeRefMap);
    const summary = sanitizeNarration(headline, []).summary;

    // KEY INVARIANT: persist event_ids into legos.stats so buildTimelineForGrain("atom")
    // in dirty-only mode can re-fetch raw events by id set.
    const subjects: Subject[] = unionSubjects(events);
    const lego: Lego = {
      coord: atom.coord,
      grain: "atom",
      start_ts: atom.start_ts,
      end_ts: atom.end_ts,
      state: "done",
      stats: {
        source: atom.source,
        scope_key: atom.scope_key,
        // Use events.length (actual narrated events) rather than atom.event_ids.length
        // (stale persisted set) so event_count reflects what was actually included.
        event_count: events.length,
        event_ids: atom.event_ids,
        voice: atom.voice,
      },
      subjects,
      timeline: "",
      content: body,
      summary,
    };

    upsertLego(db, lego);

    return {
      ok: true,
      summary,
      content: body,
      attempts,
    };
  }

  return { ok: false, attempts, failureKind: "schema" };
}
