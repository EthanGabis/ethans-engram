// src/heatfind/chunk.ts — smart size-bounded text splitter for section-grain embedding.
//
// Splits a long atom's content into size-bounded pieces so each embeds as its OWN vector: SMALL inputs never
// melt Ollama (the one-giant-vector re-embed failures), nothing is TRUNCATED (a cap drops the tail — the bug
// we chased for weeks), and each piece ranks on its OWN words (one vector can't hold 3 topics — they average
// to mush). SIZE is the guarantee; the cut is SMART — walk forward up to MAX, then back off to the nearest
// seam (sentence end, else word boundary) so a chunk never ends mid-word when a clean break sits within reach.
// Hard-cut only when no seam exists past the half-MAX floor (keeps chunks ≥ MAX/2, so a seam near the start
// can't spawn a runt). The final short remainder is merged back into its predecessor for the same reason.
//
// MAX is the only knob (env ENGRAM_CHUNK_MAX at the call site): bigger = fewer vectors (cheaper build, less
// best-of-K rank inflation) but more dilution per vector. Sweet spot = "biggest before search degrades" —
// tune empirically. Stored atom content has its newlines flattened (renderNote's clean()), so the load-bearing
// seam is the SENTENCE end; chunking the RAW source (paragraph-aware) is a later upgrade, not needed yet.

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
