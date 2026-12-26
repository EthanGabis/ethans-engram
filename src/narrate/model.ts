// Single source of truth for the narration model.
//
// service.ts (defaultNarrate for session/day/week) and
// narrate-atom-grain.ts both reach this constant via callOllamaForGrain
// in ollama-json.ts. To swap models, edit default-model.ts.
//
// =============================================================================
// THE MODEL: qwen3.6:35b-a3b-q4_K_M
// =============================================================================
//
// Locked by Decision 8.1 (amended 2026-06-11). Swapped from
// `qwen3:30b-a3b-instruct-2507-q4_K_M` after a 7-round prompt-tuning A/B
// (exact-input trace replays) + a full 30-day prod re-narration on real data:
//
//   - Faithfulness equal-or-better: ZERO invented identifiers across every
//     token-traced check (the 2507 model misattributed a commit + misread
//     Hebrew on the same data)
//   - Day/week prose superior WITH the tuned prompt gate
//     (`applyQwen36PromptPatch` in ollama-json.ts — model-following; the
//     gate IS part of this lock: qwen3.6 without it regresses on
//     actor-naming, thread coverage, and day rambling)
//   - Cost accepted: ~2× slower atoms (6.9s vs 3.6s median); ~26GB resident
//   - Hybrid-thinking model run non-thinking (think:false re-armed — load-bearing)
//
// Prior 2026-05-20 amendment: 2507 over Hermes (14/14 parse, 6.7× speed).
//
// Precedence for resolving the active model:
//   1. ENGRAM_ATOM_MODEL env (specific override — A/B experiments)
//   2. ENGRAM_MODEL env (general override — covers all narration)
//   3. ~/.engram/config.json "model" field (user-installed config)
//   4. QWEN_LOCKED (default-model.ts)
//
// HERMES_LOCKED is kept as a named constant only so old commits/scripts
// that reference it still resolve. The narrator default is QWEN.
//
// Decision 8.2 (no fallback): if the active model is unavailable, surface
// the error to the user — do NOT auto-fallback. Quality is the work.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NARRATOR_MODEL } from "./default-model";

const QWEN_LOCKED = DEFAULT_NARRATOR_MODEL;

// Retained for backwards reference (old commits, scripts referencing the
// pre-2026-05-20 lock). Not the default. Do not use without explicit env.
export const HERMES_LOCKED = "steelpuddles/hermes-4.3-36B:thinking-tools";

function readConfigModel(): string | undefined {
  try {
    const cfgPath = join(homedir(), ".engram", "config.json");
    if (!existsSync(cfgPath)) return undefined;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { model?: string };
    return cfg.model && cfg.model.length > 0 ? cfg.model : undefined;
  } catch {
    return undefined;
  }
}

export const ATOM_DEFAULT_MODEL =
  process.env.ENGRAM_ATOM_MODEL
  ?? process.env.ENGRAM_MODEL
  ?? readConfigModel()
  ?? QWEN_LOCKED;

/**
 * Hermes had a `:thinking-tools` tag that required `think: false` to
 * disable CoT output to message.thinking. Qwen3-30B-A3B-Instruct-2507 has
 * no thinking mode (see `ollama show` capabilities: completion + tools
 * only). `think: false` is still passed for safety — Ollama ignores
 * unknown flags. Don't remove without checking every model the project
 * might switch to.
 */
export const ATOM_THINK_OFF = { think: false } as const;
