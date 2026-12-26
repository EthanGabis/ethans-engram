// Minimal Ollama client. call(system, user) → { content, summary }.
// Strict output parser. Hard timeout + single retry on abort/transient errors.

import { DEFAULT_NARRATOR_MODEL } from "./default-model";
import { loadConfig } from "../config";

export interface NarrateResult {
  content: string;
  summary: string;
  raw: string;
  ok: boolean;
}

// Override with `ENGRAM_MODEL` or the `model` field in `~/.engram/config.json`.
const FALLBACK_MODEL = DEFAULT_NARRATOR_MODEL;

/**
 * Resolve the Ollama model name. Precedence:
 *   1. `ENGRAM_MODEL` env (shell or `~/.engram/.env` — see src/dotenv.ts)
 *   2. `model` field in `~/.engram/config.json`
 *   3. `FALLBACK_MODEL` constant above
 *
 * Config read is best-effort: any error (missing/invalid file) silently
 * collapses to the fallback so callOllama never crashes during inference.
 */
export function resolveModel(): string {
  const fromEnv = process.env.ENGRAM_MODEL;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  try {
    const cfg = loadConfig();
    if (cfg.model && cfg.model.length > 0) return cfg.model;
  } catch {
    // fall through to fallback
  }
  return FALLBACK_MODEL;
}
const DEFAULT_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const DEFAULT_TIMEOUT_MS = 180_000; // 3 min hard cap per attempt
const DEFAULT_MAX_ATTEMPTS = 2;

export interface OllamaOptions {
  model?: string;
  host?: string;
  numCtx?: number;
  numPredict?: number;
  temperature?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  think?: boolean;
}

export async function callOllama(
  system: string,
  user: string,
  opts: OllamaOptions = {},
): Promise<NarrateResult> {
  const model = opts.model ?? resolveModel();
  const host = opts.host ?? DEFAULT_HOST;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${host}/api/chat`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          stream: false,
          keep_alive: "10m", // keep model loaded between calls — avoids cold reloads
          think: opts.think ?? false,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          options: {
            temperature: opts.temperature ?? 0.3,
            num_ctx: opts.numCtx ?? 16384,
            num_predict: opts.numPredict ?? 4096,        // 2× headroom for rich day narrations
            repeat_penalty: opts.repeatPenalty ?? 1.1,   // explicit Ollama default — model has presence_penalty:1.5 baked in already
            repeat_last_n: opts.repeatLastN ?? 512,      // 8× default (64); covers ~2 prior paragraphs for stutter detection
            think: opts.think ?? false,
          },
        }),
      });
      clearTimeout(timer);

      if (!res.ok) {
        throw new Error(`ollama ${res.status}: ${await res.text()}`);
      }

      const data = (await res.json()) as { message?: { content?: string } };
      const raw = data.message?.content ?? "";
      return parseNarrateOutput(raw);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable =
        msg.includes("aborted") ||
        msg.includes("timed out") ||
        msg.includes("ECONNREFUSED") ||
        msg.includes("fetch failed") ||
        (err as any)?.name === "AbortError";
      if (attempt < maxAttempts && retryable) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// Warmup: forces model into memory + triggers Metal kernel compilation.
// First inference on cold qwen3:30b-a3b-instruct-2507-q4_K_M takes 1-2 min
// (Metal kernel compile); subsequent calls run in seconds. Call once at
// daemon startup before any real narrate() call. Throws on error —
// caller decides soft/hard fail policy.
export async function warmupOllama(opts: OllamaOptions = {}): Promise<{ ms: number }> {
  const model = opts.model ?? resolveModel();
  const host = opts.host ?? DEFAULT_HOST;
  const timeoutMs = opts.timeoutMs ?? 300_000; // 5 min cold-compile budget
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(`${host}/api/chat`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model, stream: false, keep_alive: "10m",
        think: false,
        messages: [{ role: "user", content: "ok" }],
        options: { num_predict: 1, temperature: 0, think: false },
      }),
    });
    if (!res.ok) throw new Error(`ollama warmup ${res.status}: ${await res.text()}`);
    return { ms: Date.now() - start };
  } finally {
    clearTimeout(timer);
  }
}

export function parseNarrateOutput(raw: string): NarrateResult {
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

  const contentMatch = stripped.match(/CONTENT:\s*([\s\S]*?)(?=\nSUMMARY:|$)/i);
  const summaryMatch = stripped.match(/SUMMARY:\s*([^\n]*)/i);

  if (!contentMatch || !summaryMatch) {
    return { content: "", summary: "", raw, ok: false };
  }

  return {
    content: contentMatch[1]!.trim(),
    summary: summaryMatch[1]!.trim(),
    raw,
    ok: true,
  };
}
