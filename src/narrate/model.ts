// The narration model, for every grain. To change it, edit default-model.ts.
//
// qwen3.6:35b-a3b-q4_K_M was chosen over qwen3:30b-a3b-instruct-2507 on real data: it invented no
// identifiers in the checked samples and wrote better day and week summaries. It needs the prompt
// changes in ollama-json.ts (`applyQwen36PromptPatch`) and runs with think:false. It is about twice as
// slow and uses about 26 GB of memory.
//
// Which model is used, first match wins:
//   1. ENGRAM_ATOM_MODEL env (for experiments)
//   2. ENGRAM_MODEL env
//   3. "model" in ~/.engram/config.json
//   4. QWEN_LOCKED (default-model.ts)
//
// There is no fallback to another model: if the active one is not available, the error is shown.
// A weaker model would lower the quality of the memory without notice.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NARRATOR_MODEL } from "./default-model";

const QWEN_LOCKED = DEFAULT_NARRATOR_MODEL;

// Not the default. Only used when a script names it.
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
 * Passed so that a model with a thinking mode does not use it. Ollama ignores the option for models
 * without one.
 */
export const ATOM_THINK_OFF = { think: false } as const;
