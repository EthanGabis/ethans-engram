// LLM output validators. Pure functions — no I/O. Used by every grain
// narrator to decide whether a parsed JSON response is acceptable or
// needs retry.
//
// Two output shapes:
//   { "summary": "<prose>", "cite"?: "#N" }
//   { "summary": "<prose>", "sentences": ["#1 <text>", "#2 <text>"] }
//
// A summary needs no cite. Every sentence must start with `#N` or `#N, #M, ...` and a space. For
// atoms every item 1..N must appear in some sentence; for the other grains only the range of the
// cites is checked.

export type ValidationFailure =
  | { kind: 'json_parse'; raw: string; error: string }
  | { kind: 'schema'; reason: string; raw: string }
  | { kind: 'inline_cite_missing'; sentenceIndex: number; inSummary: boolean; raw: string }
  | { kind: 'inline_cite_format'; sentenceIndex: number; inSummary: boolean; raw: string }
  | { kind: 'inline_cite_range'; sentenceIndex: number; inSummary: boolean; badCite: number; validRange: [number, number]; raw: string }
  | { kind: 'inline_cite_coverage'; missingItems: number[]; raw: string }
  | { kind: 'length_bounds'; which: 'summary' | 'total'; actual: number; max: number }
  | { kind: 'example_echo'; tokens: string[]; raw: string };

export interface ParsedNarration {
  summary: string;
  // The cited sentences of the {summary, sentences[]} shape. The headline shape ({summary, cite?})
  // has none, and parseStrictJson sets [] so readers can always index it.
  sentences: string[];
  // The leading cite block of the headline shape, e.g. "#1" or "#1, #2". Only atoms and clusters
  // have one.
  cite?: string;
}

/**
 * Escape stray double quotes inside the `{"summary":"…"}` envelope.
 * A copied `key:"value"` contains a quote that ends the JSON string too early. (parseStrictJson
 * repairs only quotes between Hebrew letters.) Find the real closing quote by matching the tail
 * `"(,"cite":"…")?}` from the end, and escape every unescaped `"` before it. Returns null for
 * anything that is not this envelope.
 */
function repairEnvelopeQuotes(raw: string): string | null {
  const head = raw.match(/^(\s*\{\s*"summary"\s*:\s*")/);
  if (!head || head[1] === undefined) return null;
  const startVal = head[1].length;
  const tail = raw.match(/"\s*(?:,\s*"cite"\s*:\s*"(?:[^"\\]|\\.)*"\s*)?\}\s*$/);
  if (!tail || tail.index === undefined) return null;
  const endVal = tail.index;
  if (endVal < startVal) return null;
  const value = raw.slice(startVal, endVal).replace(/(?<!\\)"/g, '\\"');
  return raw.slice(0, startVal) + value + raw.slice(endVal);
}

/**
 * Last resort for the {summary, cite?} envelope, used when every JSON.parse attempt failed. The
 * text can be good while the JSON is broken in two ways:
 *   - an unescaped `"` in the string;
 *   - the model writes a good start, then endless whitespace, and never closes the string. At
 *     temperature 0 a retry gives the same result.
 * Match the `{"summary":"` head, then the tail from the end, take what is between and collapse the
 * whitespace. Returns null when the output is not this envelope, and the normal retry applies. A
 * shortened summary is better than no cluster; the children keep the full content.
 */
function extractEnvelope(raw: string): { summary: string; cite?: string } | null {
  const head = raw.match(/\{\s*"summary"\s*:\s*"/);
  if (!head || head.index === undefined) return null;
  const rest = raw.slice(head.index + head[0].length);
  const citeTail = rest.match(/"\s*,\s*"cite"\s*:\s*"([^"]*)"\s*\}?\s*$/);
  let summary: string;
  let cite: string | undefined;
  if (citeTail && citeTail.index !== undefined) {
    summary = rest.slice(0, citeTail.index);
    cite = citeTail[1];
  } else {
    // No cite tail — strip a trailing structural "} / } if present; else take all
    // (mid-string truncation / degeneration left the string unterminated).
    summary = rest.replace(/"\s*\}\s*$/, '').replace(/\}\s*$/, '');
  }
  summary = unescapeJsonish(summary);
  return summary ? { summary, ...(cite !== undefined ? { cite } : {}) } : null;
}

/**
 * Unescape a JSON string and collapse whitespace in one pass; both extractors use it. Several
 * replace calls in a row would read `\\n` (a backslash and an n, as in `C:\new`) as a newline.
 */
function unescapeJsonish(s: string): string {
  return s
    .replace(/\\(.)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Last resort for the cluster envelope {"threads":[…],"cite"?}. A character scanner, because a
 * regex that resumes inside broken input returns fragments as threads.
 *
 * Matches only at the start of the output. A text that merely quotes `{"threads":[` further on
 * belongs to the {summary} extractor.
 * Recovery rules per element:
 *   - An element ENDS only at a quote followed by a STRUCTURAL continuation:
 *     `,` + optional ws + `"` (next element opens), `]` (array closes), or
 *     end-of-output (truncation right after a complete element — keep it).
 *   - Any other unescaped quote is content (a copied `key:"value"`) and is kept, so the
 *     sentence stays whole.
 *   - A `]` INSIDE an element is content (e.g. "[3 failed]"), never an
 *     array terminator — only the structural `]` after an element ends counts.
 *   - On the structural `]`, the cite is read strictly AFTER it (never from
 *     element content).
 *   - If the output degenerates mid-element, that element is dropped and the
 *     complete elements before it are kept: partial threads beat a
 *     forever-failing cluster (children stay verbatim beneath either way).
 */
function extractThreadsEnvelope(raw: string): { threads: string[]; cite?: string } | null {
  const head = raw.match(/^\s*(?:```(?:json)?\s*)?\{\s*"threads"\s*:\s*\[/);
  if (!head) return null;
  const rest = raw.slice(head[0].length);
  const threads: string[] = [];
  let i = 0;
  let closed = false; // saw the structural `]`
  const n = rest.length;
  while (i < n && !closed) {
    // skip ws + commas to the next element start or the array close
    while (i < n && /[\s,]/.test(rest[i]!)) i++;
    if (i >= n) break;
    if (rest[i] === ']') { closed = true; i++; break; }
    if (rest[i] !== '"') break; // malformed array body — stop, keep what we have
    i++; // into the element
    const start = i;
    let end = -1; // index just past the element's closing quote, -1 = incomplete
    while (i < n) {
      const c = rest[i]!;
      if (c === '\\') { i += 2; continue; }
      if (c === '"') {
        // Structural close only if followed by `,`+ws+`"`, `]`, or end-of-output.
        let j = i + 1;
        while (j < n && /\s/.test(rest[j]!)) j++;
        if (j >= n) {
          // End-of-output right after a quote is ambiguous: a COMPLETE trailing
          // element (keep) vs a mid-element cut that happens to end at a content
          // quote (drop). Disambiguate via the contract: thread sentences end
          // with sentence punctuation before the closing quote.
          if (i > start && /[.!?]/.test(rest[i - 1]!)) { end = i; }
          i = j;
          break;
        }
        if (rest[j] === ']') { end = i; i = j; break; }    // array closes
        if (rest[j] === ',') {
          let k = j + 1;
          while (k < n && /\s/.test(rest[k]!)) k++;
          if (k >= n || rest[k] === '"') { end = i; i = j; break; } // next element opens (or truncated)
        }
        // Otherwise: a CONTENT quote the model failed to escape — keep scanning.
      }
      i++;
    }
    if (end === -1) break; // degenerated mid-element — drop it, stop
    threads.push(unescapeJsonish(rest.slice(start, end)));
  }
  const nonEmpty = threads.filter((t) => t.length > 0);
  if (nonEmpty.length === 0) return null;
  // Cite strictly from the tail AFTER the structural `]` — element content can
  // legitimately quote `"cite":"…"` (children narrating this very codebase).
  let cite: string | undefined;
  if (closed) {
    const tail = rest.slice(i);
    const citeTail = tail.match(/^\s*,?\s*"cite"\s*:\s*"([^"]*)"/);
    if (citeTail) cite = citeTail[1]!;
  }
  return { threads: nonEmpty, ...(cite !== undefined ? { cite } : {}) };
}

export function parseStrictJson(
  raw: string,
  opts: {
    /** Narration grain. The {"threads":[…]} envelope is the CLUSTER contract —
     *  when a grain is given, threads are accepted ONLY for 'session', so an
     *  atom/day/week drifting into the cluster shape fails schema (and the
     *  retry steers it back) instead of being silently normalized. Omitted ⇒
     *  permissive (zombie callers + tests). */
    grain?: string;
  } = {},
): { ok: true; narration: ParsedNarration } | { ok: false; failure: ValidationFailure } {
  const allowThreads = opts.grain === undefined || opts.grain === 'session';
  // The abbreviation ש"ח contains an ASCII double quote that ends the JSON string too early. A
  // real JSON delimiter never stands between two Hebrew letters, so replace such a quote with
  // the Hebrew gershayim ״.
  raw = raw.replace(/([א-ת])"([א-ת])/g, '$1״$2');

  // A model may add ```json fences or leading text. Try a few strategies.
  const candidates: string[] = [
    raw.trim(),
    raw.replace(/^```(?:json)?\s*/m, '').replace(/```\s*$/m, '').trim(),
  ];
  const braceMatch = raw.match(/\{[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  // Last attempt: escape stray quotes inside the summary envelope.
  const repaired = repairEnvelopeQuotes(raw.trim());
  if (repaired) candidates.push(repaired);

  for (const cand of candidates) {
    try {
      const v = JSON.parse(cand);
      const validated = validateSchema(v, raw, allowThreads);
      if (validated.ok) return validated;
      return validated;
    } catch (_e) {}
  }
  // No candidate parsed: recover the text from the broken JSON (an unescaped quote, or output that
  // stops in the middle). Try the threads shape of the clusters first, then {summary, cite?}. null
  // leads to the json_parse failure and a retry.
  if (allowThreads) {
    const threadsExtracted = extractThreadsEnvelope(raw);
    if (threadsExtracted) return validateSchema(threadsExtracted, raw, allowThreads);
  }
  const extracted = extractEnvelope(raw);
  if (extracted) return validateSchema(extracted, raw, allowThreads);

  return { ok: false, failure: { kind: 'json_parse', raw, error: 'no parseable JSON in output' } };
}

// Accepts both shapes; the presence of `sentences` decides:
//   - {summary: string, sentences: string[]}
//   - {summary: string, cite?: string}
// For the second, `sentences` becomes [].
function validateSchema(
  v: unknown,
  raw: string,
  allowThreads: boolean = true,
): { ok: true; narration: ParsedNarration } | { ok: false; failure: ValidationFailure } {
  if (!v || typeof v !== 'object') {
    return { ok: false, failure: { kind: 'schema', reason: 'top-level not an object', raw } };
  }
  const obj = v as Record<string, unknown>;

  // The cluster shape: {"threads":["<sentence.>", …],"cite"?}. Join the threads into the summary
  // here, so later code handles one shape. When `summary` is null or empty next to a threads
  // array, use the threads.
  if (allowThreads && Array.isArray(obj.threads) && (obj.summary === undefined || obj.summary === null || obj.summary === '')) {
    const threads = obj.threads;
    for (let i = 0; i < threads.length; i++) {
      if (typeof threads[i] !== 'string') {
        return { ok: false, failure: { kind: 'schema', reason: `threads[${i}] is not a string`, raw } };
      }
    }
    const cleaned = (threads as string[]).map((t) => t.trim()).filter((t) => t.length > 0);
    if (cleaned.length === 0) {
      return { ok: false, failure: { kind: 'schema', reason: '`threads` has no non-empty elements', raw } };
    }
    if (obj.cite !== undefined && typeof obj.cite !== 'string') {
      return { ok: false, failure: { kind: 'schema', reason: '`cite` is not a string', raw } };
    }
    return {
      ok: true,
      narration: {
        summary: cleaned.join(' '),
        sentences: [],
        ...(obj.cite !== undefined ? { cite: obj.cite as string } : {}),
      },
    };
  }

  if (typeof obj.summary !== 'string') {
    return { ok: false, failure: { kind: 'schema', reason: '`summary` is not a string', raw } };
  }

  // New headline shape: no `sentences` key → {summary, cite?}.
  if (obj.sentences === undefined) {
    if (obj.cite !== undefined && typeof obj.cite !== 'string') {
      return { ok: false, failure: { kind: 'schema', reason: '`cite` is not a string', raw } };
    }
    return {
      ok: true,
      narration: {
        summary: obj.summary,
        sentences: [],
        ...(obj.cite !== undefined ? { cite: obj.cite as string } : {}),
      },
    };
  }

  // The {summary, sentences[]} shape.
  if (!Array.isArray(obj.sentences)) {
    return { ok: false, failure: { kind: 'schema', reason: '`sentences` is not an array', raw } };
  }
  for (let i = 0; i < obj.sentences.length; i++) {
    if (typeof obj.sentences[i] !== 'string') {
      return { ok: false, failure: { kind: 'schema', reason: `sentences[${i}] is not a string`, raw } };
    }
  }
  return { ok: true, narration: { summary: obj.summary, sentences: obj.sentences as string[] } };
}

// Cheap "starts with #" probe — used to distinguish "no cite at all"
// from "starts with cite but malformed."
const STARTS_WITH_HASH = /^#/;

type PrefixParse =
  | { kind: 'ok'; cites: number[] }
  | { kind: 'missing' }
  | { kind: 'format' };

// Permissive cite-block parser. The leading cite block is a sequence of
// #N tokens, optionally interleaved with decoration tokens — parenthesized
// actors (e.g. "(opus-4-7)") or bracketed coords (e.g. "[A-15808]") — and
// comma/space separators. The block ends at the first whitespace that is
// NOT followed by another cite-block-eligible token.
//
// Examples that all parse cleanly to the same cites:
//   "#1 Alice said hello."                  → [1]
//   "#1, #2 Alice and Bob agreed."          → [1, 2]
//   "#2 (opus-4-7) checked the draft."      → [2]
//   "#2, (opus-4-7) checked the draft."     → [2]
//   "#1 [A-15808] (opus-4-7) said ..."      → [1]
//
// Permissive on purpose: a strict "#N, #M" pattern would retry an output whose cite is usable,
// only because an actor name stands next to it. resolve-cites.ts keeps the extra text.
function parseCitePrefix(text: string): PrefixParse {
  if (!STARTS_WITH_HASH.test(text)) return { kind: 'missing' };
  const cites: number[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '#') {
      // #\d+ token
      const m = text.slice(i).match(/^#(\d+)/);
      if (!m) break;
      cites.push(parseInt(m[1]!, 10));
      i += m[0].length;
      continue;
    }
    if (c === '(') {
      const end = text.indexOf(')', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (c === '[') {
      const end = text.indexOf(']', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (c === ',') { i++; continue; }
    if (c === ' ' || c === '\t') {
      // Lookahead: is the next non-space-or-tab a cite-eligible character?
      let j = i;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
      if (j >= text.length) break;
      const next = text[j];
      if (next === '#' || next === '(' || next === '[' || next === ',') {
        i = j;
        continue;
      }
      // Space followed by prose → end of cite block.
      break;
    }
    // Anything else (newline, prose char, etc.) ends the cite block.
    break;
  }
  if (cites.length === 0) return { kind: 'format' };
  return { kind: 'ok', cites };
}

/**
 * Validate inline cites in a parsed narration.
 *
 * @param requireCoverage  When true (default — atom grain), every item
 *                         1..itemCount must appear in at least one sentence's
 *                         cite. When false (session / day / week grains),
 *                         only summary cite range and per-sentence cite
 *                         format + range are checked; sentences may
 *                         highlight a subset of items.
 *
 * Why grain-dependent: at atom grain the items are raw events and full
 * per-event traceability matters. At session+ grain the items are
 * already-narrated atom blocks — the atom IS the traceability unit
 * (accessible via its coord), and forcing sentence-level coverage on
 * 100+ atoms breaks model coherence (the compression that's the whole
 * point of session narration disappears under the cite-coverage pressure).
 * The summary still cites every atom (range check is still enforced),
 * so the parent-child membership is preserved at the block-storage layer
 * via event_ids/child_coords.
 */
export function validateInlineCites(
  parsed: ParsedNarration,
  itemCount: number,
  raw: string,
  requireCoverage: boolean = true,
): { ok: true } | { ok: false; failure: ValidationFailure } {
  const cited = new Set<number>();

  // A summary needs no cite; the sentences carry the coverage. If a summary starts with #N anyway,
  // it stays in the text and is not checked.

  // Sentences — these are what populate the coverage set.
  for (let i = 0; i < parsed.sentences.length; i++) {
    const sent = parsed.sentences[i]!;
    const sp = parseCitePrefix(sent);
    if (sp.kind === 'missing') {
      return { ok: false, failure: { kind: 'inline_cite_missing', sentenceIndex: i, inSummary: false, raw } };
    }
    if (sp.kind === 'format') {
      return { ok: false, failure: { kind: 'inline_cite_format', sentenceIndex: i, inSummary: false, raw } };
    }
    for (const c of sp.cites) {
      if (c < 1 || c > itemCount) {
        return {
          ok: false,
          failure: { kind: 'inline_cite_range', sentenceIndex: i, inSummary: false, badCite: c, validRange: [1, itemCount], raw },
        };
      }
      cited.add(c);
    }
  }

  // Coverage: every item 1..itemCount must be cited at least once by a
  // SENTENCE. Only enforced when requireCoverage is true — atom grain.
  // At session/day/week grains coverage is not enforced — sentences
  // cluster as the model sees fit.
  if (requireCoverage) {
    const missing: number[] = [];
    for (let n = 1; n <= itemCount; n++) {
      if (!cited.has(n)) missing.push(n);
    }
    if (missing.length > 0) {
      return { ok: false, failure: { kind: 'inline_cite_coverage', missingItems: missing, raw } };
    }
  }
  return { ok: true };
}

/**
 * Check a headline.
 *
 *   Atom / cluster: {"summary":"<one line>","cite":"#N"}   (cite optional)
 *   Day / week:     {"summary":"<short paragraph>"}        (no cite)
 *
 * `summary` must not be empty. `cite`, when present, must be a cite block that parseCitePrefix
 * accepts, and every #N must be in 1..itemCount. Length and coverage are not checked, because the
 * body is rendered by code.
 */
export function validateHeadline(
  parsed: ParsedNarration,
  itemCount: number,
): { ok: true } | { ok: false; failure: ValidationFailure } {
  if (parsed.summary.trim().length === 0) {
    return { ok: false, failure: { kind: 'schema', reason: '`summary` is empty', raw: parsed.summary } };
  }

  // No cite → day/week grain (or an atom/cluster the model chose not to cite).
  // Nothing more to check.
  if (parsed.cite === undefined) return { ok: true };

  const sp = parseCitePrefix(parsed.cite);
  if (sp.kind === 'missing' || sp.kind === 'format') {
    return { ok: false, failure: { kind: 'inline_cite_format', sentenceIndex: -1, inSummary: false, raw: parsed.cite } };
  }
  for (const c of sp.cites) {
    if (c < 1 || c > itemCount) {
      return {
        ok: false,
        failure: { kind: 'inline_cite_range', sentenceIndex: -1, inSummary: false, badCite: c, validRange: [1, itemCount], raw: parsed.cite },
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Length bounds for the non-atom grains.
// ---------------------------------------------------------------------------

export interface LengthBounds {
  summaryMax: number;
  totalMax: number;
}

export function validateLengthBounds(
  parsed: ParsedNarration,
  bounds: LengthBounds,
): { ok: true } | { ok: false; failure: { kind: 'length_bounds'; which: 'summary' | 'total'; actual: number; max: number } } {
  if (parsed.summary.length > bounds.summaryMax) {
    return { ok: false, failure: { kind: 'length_bounds', which: 'summary', actual: parsed.summary.length, max: bounds.summaryMax } };
  }
  const total = parsed.summary.length + parsed.sentences.reduce((acc, s) => acc + s.length, 0);
  if (total > bounds.totalMax) {
    return { ok: false, failure: { kind: 'length_bounds', which: 'total', actual: total, max: bounds.totalMax } };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Retry feedback: a readable message for each kind of failure.
// ---------------------------------------------------------------------------

// Where a cite failed. `sentenceIndex === -1` is the `cite` field of a headline; `inSummary` is
// the summary; otherwise it is the index of a sentence.
function citeLocus(failure: { inSummary: boolean; sentenceIndex: number }): string {
  if (failure.sentenceIndex === -1) return 'The cite';
  return failure.inSummary ? 'Summary' : `Sentence ${failure.sentenceIndex}`;
}

export function buildRetryFeedback(failure: ValidationFailure): string {
  switch (failure.kind) {
    case 'json_parse':
      // On long documents and open questions the model answers the text instead of narrating it,
      // and repeats that on every retry. It follows the last instructions best, so the feedback
      // states the required shape again at the end.
      return (
        `Your output was not valid JSON. You are NARRATING the timeline items in third person — ` +
        `do NOT answer questions asked in them and do NOT continue or complete the documents they contain. ` +
        `Output exactly one JSON object, nothing before or after it, in the required schema ` +
        `(e.g. {"summary":"..."} with its required fields). Invalid raw output was: ${failure.raw.slice(0, 200)}`
      );
    case 'schema':
      return `Your JSON did not match the required schema: ${failure.reason}`;
    case 'inline_cite_missing':
      return `${citeLocus(failure)} is missing a leading #N cite prefix.`;
    case 'inline_cite_format':
      return `${citeLocus(failure)} has a malformed cite. Use #N or #N, #M format.`;
    case 'inline_cite_range':
      return `${citeLocus(failure)} references #${failure.badCite} which is out of range [${failure.validRange[0]}, ${failure.validRange[1]}].`;
    case 'inline_cite_coverage':
      return `Items ${failure.missingItems.join(', ')} were not cited by any sentence. Every item must appear in at least one sentence.`;
    case 'length_bounds':
      return `Your ${failure.which} was ${failure.actual} chars; max is ${failure.max}. Compress further.`;
    case 'example_echo':
      return (
        `Your output copied placeholder tokens from the instructions' EXAMPLE (${failure.tokens.join(', ')}). ` +
        `Those angle-bracket names are illustration slots, not content. Rewrite your output from the ITEMS above, ` +
        `using the actual people, files, topics, and numbers the items contain.`
      );
  }
}

// ---------------------------------------------------------------------------
// Script check: non-Latin letters in the summary that are not in the source (未开始 for "not
// started", Cyrillic instead of Hebrew). Letters copied from the source are fine, and punctuation
// is never flagged, because only \p{L} counts.
// ---------------------------------------------------------------------------

export function validateScriptNovelty(
  summary: string,
  source: string,
): { ok: true } | { ok: false; offending: string } {
  const sourceChars = new Set(source);
  const offendingChars = new Set<string>();

  for (const c of summary) {
    // Only care about Unicode letters (\p{L}), not punctuation/symbols.
    if (!/\p{L}/u.test(c)) continue;
    // Latin-script letters are always fine — the summary prose is English.
    if (/\p{Script=Latin}/u.test(c)) continue;
    // Non-Latin letter present in the source — fine (faithfully copied).
    if (sourceChars.has(c)) continue;
    // Non-Latin letter NOT in source — model invented it.
    offendingChars.add(c);
  }

  if (offendingChars.size > 0) {
    return { ok: false, offending: [...offendingChars].join('') };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Example check: the model sometimes completes the prompt's <example> instead of narrating, and
// returns its placeholders ("<actor-a> studied <topic-1>…"). Only placeholders with a hyphen count,
// because <div> or <time> can be real content. A token that is in the source is never flagged. At
// temperature 0 a plain retry repeats the error, so the retry includes feedback.
// ---------------------------------------------------------------------------

const EXAMPLE_SLOT_RE = /<[a-z][a-z0-9]*(?:-[a-z0-9]+)+>/g;

export function validateExampleEcho(
  summary: string,
  source: string,
): { ok: true } | { ok: false; failure: ValidationFailure } {
  const tokens = [...new Set(summary.match(EXAMPLE_SLOT_RE) ?? [])].filter((t) => !source.includes(t));
  if (tokens.length === 0) return { ok: true };
  return { ok: false, failure: { kind: 'example_echo', tokens, raw: summary } };
}
