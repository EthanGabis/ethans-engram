// Post-processing pass: fix known wrong-script substitutions where a
// model emitted a Cyrillic or Latin character that visually mimics a Hebrew
// letter, mid-Hebrew-word. This is a well-documented LLM failure mode that
// affects dense and MoE models alike (the tokenizer often shares an embedding
// across visually-similar codepoints, and the decoder occasionally samples
// the wrong-script variant).
//
// Why post-process instead of prompt: prompt instructions are probabilistic.
// We've seen the model produce `אהрон` (Hebrew `אה` + Cyrillic `рон`) even
// with explicit "use only Hebrew script in Hebrew quotes" rules. A character-
// level deterministic mapping is the only reliable fix.
//
// Why ONLY adjacent-to-Hebrew: the mapping is intentionally narrow. We only
// rewrite a suspect character when it appears within 2 chars of a real
// Hebrew character. This protects legitimate Cyrillic content (e.g. quoting
// a Russian-language source) from getting smashed into Hebrew.
//
// Add new mappings only after observing them in production output. The
// mapping table is a record of OBSERVED failure modes, not a theoretical
// list of every possible visual lookalike.

const HEBREW_RANGE_RE = /[֐-׿]/;

/**
 * Wrong-script characters that the model substitutes for Hebrew letters
 * when emitting Hebrew words. Mapped to the correct Hebrew character.
 *
 * Observed substitutions (extend as new ones surface):
 *   Cyrillic `р` (U+0440) → Hebrew `ר` (U+05E8, resh)
 *   Cyrillic `о` (U+043E) → Hebrew `ו` (U+05D5, vav — Hebrew's "o"-vowel)
 *   Cyrillic `н` (U+043D) → Hebrew `ן` (U+05DF, final nun)
 *
 * These three together fix the full `рон` substring → `רון` (e.g., the
 * name `אהרון` / Aharon, mangled as `אהрон`). The model emits
 * `рон` as a wholesale substring (Russian-language affix in its training)
 * rather than generating each Hebrew letter individually.
 */
const SUSPECT_TO_HEBREW: Record<string, string> = {
  "р": "ר", // Cyrillic 'р' → Hebrew 'ר' (resh)
  "о": "ו", // Cyrillic 'о' → Hebrew 'ו' (vav, the 'o' vowel)
  "н": "ן", // Cyrillic 'н' → Hebrew 'ן' (final nun)
};

export interface SanitizeResult {
  text: string;
  substitutions: number;
}

/**
 * Replace wrong-script characters that appear adjacent to Hebrew with the
 * correct Hebrew letter. Returns the fixed text + count of substitutions
 * made (caller can warn / log when > 0).
 */
export function sanitizeHebrewContamination(text: string): SanitizeResult {
  let substitutions = 0;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const replacement = SUSPECT_TO_HEBREW[ch];
    if (replacement === undefined) {
      out += ch;
      continue;
    }
    // Adjacency window: 2 chars before + 2 chars after. If any of those is
    // Hebrew, this is almost certainly a wrong-script substitution inside a
    // Hebrew word.
    const prev = text.slice(Math.max(0, i - 2), i);
    const next = text.slice(i + 1, i + 3);
    if (HEBREW_RANGE_RE.test(prev) || HEBREW_RANGE_RE.test(next)) {
      out += replacement;
      substitutions++;
    } else {
      out += ch;
    }
  }
  return { text: out, substitutions };
}

// X1 backstop — generated-noise strip. CJK ranges + control sentinels are
// NEVER legitimate in this journal's data (sources are English / Hebrew /
// some Cyrillic). When the model emits them it is GENERATING, not copying —
// e.g. rendering "not started" as "未开始", or echoing a "<<...>>" sentinel.
// Removal is safe: Hebrew and Cyrillic are NOT in the CJK ranges, so copied
// proper nouns survive untouched.
function isCjkCode(c: number): boolean {
  return (
    (c >= 0x3000 && c <= 0x303f) || // CJK punctuation
    (c >= 0x3040 && c <= 0x30ff) || // Hiragana + Katakana
    (c >= 0x3400 && c <= 0x4dbf) || // CJK Ext-A
    (c >= 0x4e00 && c <= 0x9fff) || // CJK Unified
    (c >= 0xac00 && c <= 0xd7af) || // Hangul syllables
    (c >= 0xff00 && c <= 0xffef) || // Fullwidth forms
    (c >= 0x1100 && c <= 0x11ff)    // Hangul Jamo
  );
}

export interface StripResult {
  text: string;
  stripped: number;
}

/**
 * Remove GENERATED noise the model never copied from source: CJK runs and
 * "<<...>>" control sentinels. Tidies leftover double-spaces. Returns the
 * cleaned text + count removed (caller can log when > 0).
 */
export function stripGeneratedNoise(text: string): StripResult {
  let stripped = 0;
  let out = text.replace(/<<[^>]*>>/g, () => {
    stripped++;
    return "";
  });
  let buf = "";
  for (const ch of out) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isCjkCode(cp)) {
      stripped++;
      continue;
    }
    buf += ch;
  }
  out = buf;
  if (stripped > 0) out = out.replace(/ {2,}/g, " ").trim();
  return { text: out, stripped };
}

/**
 * Sanitize a parsed narration (summary + sentences). Returns the sanitized
 * pair plus the total substitution count across all strings — useful for
 * logging / diagnostics.
 */
export function sanitizeNarration(
  summary: string,
  sentences: string[],
): { summary: string; sentences: string[]; substitutions: number } {
  const s = sanitizeHebrewContamination(summary);
  const sents = sentences.map(sanitizeHebrewContamination);
  // X1: also strip generated CJK + control sentinels (never legit here).
  const sFinal = stripGeneratedNoise(s.text);
  const sentsFinal = sents.map((x) => stripGeneratedNoise(x.text));
  const total =
    s.substitutions +
    sents.reduce((a, b) => a + b.substitutions, 0) +
    sFinal.stripped +
    sentsFinal.reduce((a, b) => a + b.stripped, 0);
  return {
    summary: sFinal.text,
    sentences: sentsFinal.map((x) => x.text),
    substitutions: total,
  };
}
