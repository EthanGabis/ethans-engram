// Regenerate src/cli/onboarding-text.ts from /ONBOARDING.md — the single source.
// Run it by hand after an edit to ONBOARDING.md.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const md = readFileSync(join(root, "ONBOARDING.md"), "utf8");

// Escape for embedding in a JS template literal: backslash, backtick, then ${.
const esc = md
  .replace(/\\/g, "\\\\")
  .replace(/`/g, "\\`")
  .replace(/\$\{/g, "\\${");

const out =
  "// AUTO-GENERATED from /ONBOARDING.md by scripts/sync-onboarding.ts — do not edit by hand.\n" +
  "// This is what `engram` (no args) serves to an agent. Regenerate it with: bun scripts/sync-onboarding.ts\n" +
  "export const ONBOARDING_TEXT = `" + esc + "`;\n";

writeFileSync(join(root, "src", "cli", "onboarding-text.ts"), out);
console.log(`synced onboarding-text.ts (${md.length} chars) from ONBOARDING.md`);
