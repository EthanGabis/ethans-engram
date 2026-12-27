// src/heatfind/chunk.ts — splits a long atom's content into chunks of limited size for embedding.
//
// One vector for a long text averages its topics, and a length cap would drop the end of the text. Each
// chunk gets its own vector instead. Walk forward up to MAX, then back to the nearest seam (a sentence end,
// else a word boundary). Cut inside a word only when no seam exists in the second half, so a chunk is never
// shorter than MAX/2. A short remainder is merged into the chunk before it.
//
// MAX (env ENGRAM_CHUNK_MAX at the call site): larger means fewer vectors but more topics per vector.
// Stored content has no newlines (clean() removes them), so the sentence end is the seam that matters.

const FLOOR = 0.5; // accept a backoff seam only past MAX/2 — below it, hard-cut (so a near-start seam can't spawn a runt)
const MERGE = 1 / 3; // a final remainder shorter than MAX/3 carries too little signal to be its own vector → fold it into the previous chunk
const SENT = /[.!?。؟](?:\s|$)/g; // sentence terminator + boundary (covers en/he/ar/cjk); /g for lastSeam

// latest position (match end) in (min, end] where `re` matches; -1 if none. re MUST be /g.
const lastSeam = (s: string, min: number, end: number, re: RegExp): number => {
  let at = -1; re.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) { const i = m.index + m[0].length; if (i > end) break; if (i > min) at = i; }
  return at;
};

export function chunkText(text: string, max: number): string[] {
  const t = text.replace(/\s+/g, " ").trim(); // content is already flattened; normalize so the bound is exact
  if (max <= 0 || t.length <= max) return t ? [t] : [];
  const out: string[] = [];
  for (let i = 0; i < t.length; ) {
    const hard = Math.min(i + max, t.length);
    if (hard === t.length) { out.push(t.slice(i).trim()); break; } // last piece (may be short — merged below)
    const floor = i + max * FLOOR;
    const sent = lastSeam(t, floor, hard, SENT);
    const word = sent < 0 ? t.lastIndexOf(" ", hard) : -1; // only look for a word break if no sentence break
    const end = sent > 0 ? sent : word > floor ? word + 1 : hard; // sentence > word > hard-cut at MAX
    out.push(t.slice(i, end).trim());
    i = end;
  }
  if (out.length > 1 && out[out.length - 1]!.length < max * MERGE) out[out.length - 2] += " " + out.pop(); // no runt tail
  return out.filter((c) => c.length > 0);
}
