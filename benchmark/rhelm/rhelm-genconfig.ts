#!/usr/bin/env bun
// Writes one engram config per character (rhelm-config-<CHAR>.json).
//
// rhelm-narrate.ts writes user.md from the config and rhelm-eval.ts sets ENGRAM_CONFIG to it, so a
// shared file would narrate every character under one identity.
// name = directory name with spaces, email = the most frequent address in the data (the import derives
// it the same way), user_actor = first name without a title, in lower case. Keep `sources:{}` and
// `meta.connected_migration_v1` as they are: together they stop the migration that would connect and
// fetch a live Gmail account.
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
