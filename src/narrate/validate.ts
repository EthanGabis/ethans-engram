// LLM output validators. Pure functions — no I/O. Used by every grain
// narrator to decide whether a parsed JSON response is acceptable or
// needs retry.
//
// Output shape:
//   { "summary": "<prose>", "sentences": ["#1 <text>", "#2 <text>"] }
//
// SUMMARY is pure prose — no cite prefix required (changed 2026-05-24;
// the prior requirement was contributing nothing to coverage and was
// producing 100% first-attempt failures when example prompts shipped
// without summary cite prefix). Every SENTENCE string MUST start with
// `#N` or `#N, #M, ...` followed by whitespace. At atom grain, every
// item number 1..N must appear in at least one sentence's cite (coverage).
// At session/day/week grains, coverage is not enforced — sentences
// cluster as the model sees fit, cites are range-validated only.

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
  // Legacy {summary, sentences[]} shape: the cited sentence list. The new
  // headline shape ({summary, cite?}) carries no sentences — parseStrictJson
  // fills this with `[]` so legacy readers (which index `.sentences`) never
  // crash while the consumers are migrated (Tasks 2.4 / 2.5).
  sentences: string[];
  // New headline shape (Task 2.2): the optional leading cite block, e.g.
  // "#1" or "#1, #2". Present only at atom + cluster grains; day/week omit it.
  cite?: string;
}

/**
 * FIX-B: escape stray inner double-quotes inside the `{"summary":"…"}` envelope.
 * The gershayim repair in parseStrictJson only fixes HEBREW-flanked quotes; an
 * English `key:"value"` copied verbatim from source (e.g. `pair_state:"half_paired"`)
 * still emits an unescaped inner `"` that prematurely terminates the JSON string and
 * truncates the summary. We anchor on the known envelope, find the STRUCTURAL closing
 * quote by matching the tail `"(,"cite":"…")?}` from the END (so an inner `"` can never
 * be mistaken for it), and escape every unescaped `"` in the value. Returns null on
 * anything that isn't the envelope → zero behavior change for output that already parses.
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
 * FINAL-FALLBACK structural extractor for the {summary, cite?} envelope, used only
 * when every JSON.parse candidate (incl. repairEnvelopeQuotes) failed. Two observed
 * producers of valid-prose-inside-broken-JSON:
 *   - an unescaped string-internal `"` the model emitted (English key:"value" with
 *     no recoverable tail; the gershayim case is now prevented input-side);
 *   - OUTPUT DEGENERATION: the model writes a good summary prefix then collapses
 *     into endless whitespace runs and never closes the string (observed 2026-06-09,
 *     S-…T15:09 — 4/4 attempts, dropped the cluster and orphaned 10 atoms to the
 *     day root). Retries can't fix it (temp-0 degenerates identically), so without
 *     salvage the cluster fails forever on every re-narration.
 * Anchor the `{"summary":"` head, then the `","cite":"…"}` / `"}` tail from the END
 * (an inner `"` can never be mistaken for the closing delimiter), take everything
 * between as the summary, collapse whitespace runs, trim. Returns null when the
 * output isn't this envelope — genuine garbage still falls through to json_parse
 * failure → retry. A truncated-but-real summary beats a dropped cluster: the
 * children's content is preserved verbatim beneath it either way.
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

/** Single-pass JSON-string unescape + degeneration-whitespace collapse, shared
 *  by both structural extractors. Single-pass matters: the old chained
 *  .replace(/\\n/)…(/\\\\/) decoded a literal backslash-n (`\\n` in the JSON,
 *  e.g. `C:\new` or regex source) into backslash+REAL-newline because the \n
 *  pass consumed the second backslash of the `\\` pair first. */
function unescapeJsonish(s: string): string {
  return s
    .replace(/\\(.)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * FINAL-FALLBACK structural extractor for the cluster {"threads":[…],"cite"?}
 * envelope (a character scanner, not regex — regex resync on broken input
 * promoted garbage fragments to threads; proven in review 2026-06-10).
 *
 * Anchored at OUTPUT START: every well-intentioned cluster output begins with
 * the envelope (format:"json" + the prompt's example), while broken atom/day
 * outputs that merely QUOTE `{"threads":[` mid-prose (engram narrates its own
 * development) must fall through to the {summary} extractor — an unanchored
 * head let the threads extractor hijack those (proven).
 *
 * Recovery rules per element:
 *   - An element ENDS only at a quote followed by a STRUCTURAL continuation:
 *     `,` + optional ws + `"` (next element opens), `]` (array closes), or
 *     end-of-output (truncation right after a complete element — keep it).
 *   - Any other unescaped quote is treated as CONTENT (the model copied an
 *     unescaped `key:"value"` quote — the FIX-B / pair_state class) and kept,
 *     making that recovery LOSSLESS rather than fragmenting the sentence.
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
  // Task 3.2 — gershayim normalization.
  // The Hebrew shekel abbreviation ש"ח contains an ASCII double-quote that
  // prematurely terminates the JSON string. A real JSON delimiter `"` is never
  // flanked by two Hebrew letters — only a content quote is. Replace ASCII `"`
  // between two Hebrew letters with the Hebrew gershayim character ״ so the
  // JSON parses cleanly. This won't touch JSON delimiters or escaped quotes
  // around Hebrew phrases — those aren't letter-flanked on both sides.
  raw = raw.replace(/([א-ת])"([א-ת])/g, '$1״$2');

  // Hermes 4.3 may emit ```json fences or leading text. Try a few strategies.
  const candidates: string[] = [
    raw.trim(),
    raw.replace(/^```(?:json)?\s*/m, '').replace(/```\s*$/m, '').trim(),
  ];
  const braceMatch = raw.match(/\{[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  // FIX-B: last-resort candidate — escape stray inner quotes in the summary
  // envelope (English key:"value" leaks the gershayim repair doesn't catch).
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
  // FINAL FALLBACK: no JSON.parse candidate worked — recover the envelope
  // structurally (unescaped inner quote with no repairable tail, or a
  // degeneration/truncation that never closed the string). Threads shape first
  // (the cluster contract; observed truncation mid-array on machine-noise
  // children), then the {summary, cite?} shape. null → fall through to
  // json_parse failure → retry (genuine garbage still retries).
  if (allowThreads) {
    const threadsExtracted = extractThreadsEnvelope(raw);
    if (threadsExtracted) return validateSchema(threadsExtracted, raw, allowThreads);
  }
  const extracted = extractEnvelope(raw);
  if (extracted) return validateSchema(extracted, raw, allowThreads);

  return { ok: false, failure: { kind: 'json_parse', raw, error: 'no parseable JSON in output' } };
}

// Accepts BOTH output shapes, branching on the presence of `sentences`:
//   - legacy  {summary: string, sentences: string[]}            (cited sentence list)
//   - new     {summary: string, cite?: string}                  (Task 2.2 headline)
// The new shape is detected by the ABSENCE of `sentences`. For the new shape
// we synthesize `sentences: []` so legacy consumers that index `.sentences`
// keep working until they're migrated (Tasks 2.4 / 2.5).
function validateSchema(
  v: unknown,
  raw: string,
  allowThreads: boolean = true,
): { ok: true; narration: ParsedNarration } | { ok: false; failure: ValidationFailure } {
  if (!v || typeof v !== 'object') {
    return { ok: false, failure: { kind: 'schema', reason: 'top-level not an object', raw } };
  }
  const obj = v as Record<string, unknown>;

  // Cluster THREADS shape (2026-06-10): {"threads":["<sentence.>", …],"cite"?}.
  // One string per thread, normalized HERE into the canonical ParsedNarration
  // (summary = elements joined with a space) so every downstream consumer —
  // validateHeadline, stripGeneratedNoise, persistence, cite resolution —
  // works unchanged. Only the cluster prompt requests this shape; atom keeps
  // {summary, cite?} and day/week keep {summary}.
  // summary == null / '' alongside a threads array = the model hedging between
  // contracts during rollout — prefer the recoverable threads content.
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

  // Legacy shape: {summary, sentences[]}.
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
//   "#2 (opus-4-7) reviewed the plan."      → [2]
//   "#2, (opus-4-7) reviewed the plan."     → [2]   ← model's malformed cite
//   "#1 [A-15808] (opus-4-7) said ..."      → [1]
//
// Why permissive (v1.3): strict "#N or #N, #M only" forced retries on
// model output that already had a valid #N inside the block but added an
// adjacent decoration token (actor name, coord). The cite link works fine
// — the #N is extractable — so accept the format and extract only #Ns.
// The decoration is preserved verbatim by substituteCites in resolve-cites.ts.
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

  // Summary cite requirement REMOVED 2026-05-24. The summary is now pure
  // prose — no #N prefix required. Rationale: summary cites contributed
  // nothing to coverage (it was always sentence-only) and produced a 100%
  // first-attempt-failure rate when the example prompts shipped without
  // cite prefix in their summary JSON. Sentences still carry the full
  // coverage contract.
  //
  // If the summary HAPPENS to contain a leading #N block (some models still
  // emit one), it's left in the prose harmlessly — we don't strip or
  // validate it.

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
 * Validate the NEW headline output contract (Task 2.2).
 *
 *   Atom / Cluster: {"summary":"<one line>","cite":"#N"}   (cite optional)
 *   Day   / Week:   {"summary":"<short paragraph>"}        (no cite)
 *
 * Rules — deliberately MINIMAL (the body is now a deterministic render, so the
 * old mechanical quality gates are gone):
 *   - `summary` must be non-empty (after trimming whitespace).
 *   - `cite` is OPTIONAL. When present, it is a leading `#N` cite block
 *     (`#N` or `#N, #M`, with the v1.3-permissive decoration tokens allowed);
 *     every extracted #N must be in 1..itemCount.
 *   - NO length cap, NO coverage requirement, NO anchor-substring check.
 *
 * Reuses `parseCitePrefix` (the same permissive parser the legacy sentence
 * path uses) so `"#2, (opus-4-7)"` resolves to cite=[2].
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
// Length bounds — advisory check for session/day/week grains.
// Retry-with-feedback wiring is a follow-up (Phase 4). For now these surface
// as advisory log lines so bounds can be tuned empirically before tightening.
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
// Retry feedback — human-readable message for each failure kind.
// Used by the atom narrator's retry loop; will be wired to non-atom grains
// in Phase 4 once bounds are calibrated.
// ---------------------------------------------------------------------------

// Human-readable locus for a cite failure. `sentenceIndex === -1` is the
// new headline-cite path (the cite is the `cite` field, not a sentence);
// `inSummary` is the legacy summary path; otherwise it's a sentence index.
function citeLocus(failure: { inSummary: boolean; sentenceIndex: number }): string {
  if (failure.sentenceIndex === -1) return 'The cite';
  return failure.inSummary ? 'Summary' : `Sentence ${failure.sentenceIndex}`;
}

export function buildRetryFeedback(failure: ValidationFailure): string {
  switch (failure.kind) {
    case 'json_parse':
      // The weakest failure needs the strongest feedback (2026-07-03): on dense
      // structured docs / open-question convos, temp-0 qwen3.6 ANSWERS or
      // CONTINUES the content instead of narrating it — and re-emits the same
      // prose every retry unless the contract is restated last (this model
      // obeys by recency). 17 deterministic RHELM failures traced here.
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
// Task 3.1 — script-novelty validator.
// Detects non-Latin LETTERS in the summary that were NOT present in the source
// text. Catches CJK contamination (e.g. 未开始 for "not started") and
// Cyrillic-for-Hebrew confusion where the introduced characters are absent
// from the source. Hebrew/Arabic/etc. letters COPIED from the source are fine
// (they will be in sourceChars). Punctuation, symbols, dashes, and quotes
// (including the gershayim ״ from Task 3.2) are never flagged — they are not
// \p{L} letters.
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
// Example-echo validator (2026-08-07).
// On homogeneous ask→explain agent-chat clusters, temp-0 qwen3.6 can complete
// the prompt's <example> block instead of narrating — emitting the example's
// angle-bracket slot tokens verbatim ("<actor-a> studied <topic-1>…"; 3/454
// clusters on the LifeBench fenghaoran bake; a stock-prompt A/B proved the
// class predates the 2026-08 prompt changes). Only HYPHENATED slot tokens
// are flagged (<actor-a>, <topic-1>, <name-in-source-script>): single-word
// brackets like <div> or <time> can be legitimate copied content, and every
// observed echo carried hyphenated slots. A token present in the SOURCE is
// never flagged (copy-don't-generate stays safe). Deterministic at temp 0 →
// the cure is feedback-retry (json_parse-class precedent: feedback restating
// the contract cured 17/17 deterministic failures).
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
