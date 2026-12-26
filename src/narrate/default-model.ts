// The one place that names the default narrator model. A leaf module with no imports and no
// environment reads, so config.ts can use it before ~/.engram/.env is loaded.
export const DEFAULT_NARRATOR_MODEL = "qwen3.6:35b-a3b-q4_K_M";
