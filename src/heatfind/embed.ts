// src/heatfind/embed.ts — Ollama embeddings for heatfind (ported from the prototype).
//
// qwen3-embedding:4b (dim 2560): coexists on-GPU with the live narration daemon's qwen3.6 without OOMing; query mode gets an
// instruct prefix (asymmetric query↔doc), doc mode does not. The 4b model is the only thing tying the median/10 abstain factor to a
// specific embedder — re-verify that factor if this is swapped (e.g. the 0.6B small-laptop model).
//
// Two callers, two retry policies: the BUILD (long, GPU-contended) tolerates a long backoff; the QUERY path must NOT (a 42s backoff
// would hang `find`) → it passes retries:1 + a short timeout and falls back to keyword search via ollamaReachable().

const HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const MODEL = process.env.ENGRAM_EMBED_MODEL ?? "qwen3-embedding:4b";
const QUERY_INSTRUCT = "Instruct: Given a question about a person's digital life (messages, emails, code sessions, calendar), retrieve the most relevant events.\nQuery: ";

async function embedOnce(input: string[], timeoutMs: number): Promise<number[][]> {
  const res = await fetch(new URL("/api/embed", HOST), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, input }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`ollama /api/embed ${res.status}`);
  const j = (await res.json()) as { embeddings: number[][] };
  if (!j.embeddings?.length) throw new Error("ollama returned no embeddings");
  return j.embeddings;
}

export type EmbedOpts = { retries?: number; backoffMs?: number; timeoutMs?: number };

export async function embed(texts: string[], kind: "query" | "doc", opts: EmbedOpts = {}): Promise<number[][]> {
  const { retries = 6, backoffMs = 2000, timeoutMs = 120000 } = opts;
  const input = kind === "query" ? texts.map((t) => QUERY_INSTRUCT + t) : texts;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try { return await embedOnce(input, timeoutMs); }
    catch (e) { lastErr = e; if (attempt < retries) await new Promise((r) => setTimeout(r, attempt * backoffMs)); }
  }
  throw new Error(`embed failed after ${retries} attempt(s): ${lastErr}`);
}

// fast availability probe for the query path — NOT the long backoff. Used by find→heatfind routing to decide fallback.
export async function ollamaReachable(timeoutMs = 1500): Promise<boolean> {
  try { return (await fetch(new URL("/api/tags", HOST), { signal: AbortSignal.timeout(timeoutMs) })).ok; }
  catch { return false; }
}
