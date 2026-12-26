#!/usr/bin/env bun
// rhelm-genconfig.ts — generate the PER-CHARACTER engram config files (rhelm-config-<CHAR>.json).
//
// The shared rhelm-config.json hardcodes Ellis's identity; rhelm-narrate.ts writes each char's
// user.md FROM the config and rhelm-eval.ts points ENGRAM_CONFIG at it — so running character #2
// against the shared file narrates AS ELLIS (the Yu-Xiaowei contamination class).
// This generates one config per character: name = dir name (underscores→spaces), email = the
// costume's MODAL address (same derivation the ingest uses, so identities always agree),
// user_actor = first name after any title, lowercased. `sources:{}` + `meta.connected_migration_v1`
// are kept VERBATIM — that exact shape blocks the connected-migration/live-gmail-fetch foot-gun.
import { join } from "node:path";
import { homedir } from "node:os";
import { readdirSync, writeFileSync } from "node:fs";
import { costumeCharacter } from "./rhelm-costume.ts";

const RR = join(homedir(), ".engram-rag-pilot");
const ROOT = join(RR, "rhelm", "data");
const TITLES = new Set(["dr.", "justice", "prof.", "mr.", "ms.", "mrs."]);

const chars = readdirSync(join(ROOT, "conversations")).filter((c) => !c.startsWith("."));
for (const char of chars) {
  const { stats } = costumeCharacter(ROOT, char); // read-only dry-run; charEmail = modal address
  const name = char.replace(/_/g, " ");
  const first = name.split(" ").filter((t) => !TITLES.has(t.toLowerCase()))[0] ?? name;
  const cfg = {
    user: { primary: { name, email: stats.charEmail || "user@example.com" } },
    user_actor: first.toLowerCase(),
    model: "qwen3.6:35b-a3b-q4_K_M",
    sources: {},
    meta: { connected_migration_v1: 1700000000 },
  };
  const out = join(RR, `rhelm-config-${char}.json`);
  writeFileSync(out, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`${char}  →  ${cfg.user.primary.name} <${cfg.user.primary.email}>  actor=${cfg.user_actor}`);
}
console.log(`\n${chars.length} configs written to ${RR}/rhelm-config-<CHAR>.json`);
