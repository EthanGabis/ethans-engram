// Engram-native atom narrator. Replaces renew's narrate-atom.ts for the
// fractal-grain pipeline. Persists to the legos table (grain='atom') instead
// of the deprecated blocks table. Failures leave NO row — replayDirtyOnly
// retries the constituent ts range on the next cycle.
//
// Task 2.4 (2026-06-02) — the atom BODY (`content`) is now a DETERMINISTIC
// verbatim render of the turns (no LLM pass over it), and the LLM writes only
// the one-line headline (`summary`, validated by `validateHeadline`). The
// legacy {summary, sentences} parse + resolveAtomCites + every-item-cite
// coverage retry are gone from the body path. Two LOCKED decisions:
//   1. "User" resolves to the journal-keeper's display name in the renderer
//      (atom-render.ts userLabel) — there is no LLM pass to resolve it now.
//   2. the leading `#N ` event markers (prompt scaffolding) are stripped from
//      the persisted body (atom-render.ts stripCiteMarkers).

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
  /** Prior-sibling context (Phase 3): the previous moment's headline, fed to
   *  the model so continuation back-references ("the fix", "it") resolve. When
   *  omitted, it is computed from the DB (previous done atom in the same
   *  source+scope within PRIOR_CONTEXT_MAX_GAP_SEC). Pass "" to force NO
   *  context (the model sees no CONTEXT block). */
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

// Atoms whose total event payload exceeds this byte threshold cannot fit in
// the 32K-token context window after the prompt overhead (~3K tokens for
// system prompt + ~200 for USER block). Conservative limit: 50K chars ≈ 12-14K
// tokens at qwen3's ~3.5-4 chars/token ratio, leaving 18K+ headroom.
// Caught in production 2026-05-25: a single claude/user_said event with a
// 138K-char Claude Code session-log paste retried 10 times before failing,
// burning ~5 hours of wall time on a hopeless cause.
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

  // Prior-sibling context (Phase 3, 2026-06-02): feed the previous moment in
  // THIS conversation (same source+scope_key, within the recency bound) so a
  // continuation atom resolves its back-references instead of being born vague.
  // ATOMS ONLY — clusters/days bleed if given prior context. A caller may inject
  // an explicit `context` (tests / special paths); the DB-computed prior is the
  // default. The BASE prompt's CONTEXT guardrail bounds how the model uses it.
  const context =
    opts.context ??
    priorSiblingHeadline(db, {
      source: atom.source,
      scopeKey: atom.scope_key,
      beforeTs: atom.start_ts,
    });
  const baseUserPrompt = buildAtomUserPrompt({ user: opts.user, items, context });

  // The atom BODY is deterministic — it does NOT depend on the LLM. Compute it
  // once, up-front, from the rendered items:
  //   1. unescapeCiteRefs — restore any `‹ref-A›` source-cite escapes the
  //      renderer applied back to their original `#N` form (LOCKED 2 then
  //      strips the LEADING markers; mid-line refs are preserved).
  //   2. stripCiteMarkers — drop the leading `#N ` per-line event markers
  //      (prompt scaffolding, not content). [LOCKED 2]
  //   3. sanitizeNarration — keep the Cyrillic→Hebrew visual-confusable net.
  // "User" is already resolved to the journal-keeper's display name by the
  // renderer (atom-render.ts userLabel). [LOCKED 1]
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

    // The LLM writes ONLY the one-line headline (Task 2.4). Validate the new
    // {summary, cite?} contract — non-empty summary, in-range cite if present.
    // No coverage, no resolveAtomCites, no body re-narration.
    const headlineOk = validateHeadline(parsed.narration, events.length);
    if (!headlineOk.ok) {
      if (attempts <= maxRetries) {
        userPrompt = baseUserPrompt + buildRetryFeedback(headlineOk.failure);
        continue;
      }
      return { ok: false, attempts, failureKind: headlineOk.failure.kind };
    }

    // Task 3.1 — script-novelty check (ATOM grain only).
    // Detect non-Latin letters the model invented that are absent from the
    // source (e.g. CJK contamination like 未开始). Hebrew/Arabic/etc. copied
    // verbatim from the source are fine — only invented non-Latin chars are
    // flagged. After MAX_RETRIES, accept rather than hard-fail.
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

    // Example-echo check (2026-08-07): reject headlines that copy the prompt
    // example's placeholder slots ("<actor-a> …"). Source-present tokens never
    // flag; same accept-after-MAX policy as the novelty check above.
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
