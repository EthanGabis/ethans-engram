#!/usr/bin/env bun
// rhelm-narrate.ts — run the REAL daemon catchup on a RHELM sandbox DB (the engram way:
// orchestrator → real narrators → locked qwen3.6), and EXIT on `catchup_done` so a background
// run notifies on completion. Sandbox-isolated; never touches prod.
import { join } from "node:path";
import { homedir } from "node:os";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
const RR = join(homedir(), ".engram-rag-pilot");
const DB = process.env.RHELM_DB ?? join(RR, `rhelm-${CHAR}.db`);
// PER-CHARACTER config (rhelm-genconfig.ts) — the shared rhelm-config.json hardcodes Ellis's
// identity and would narrate every character AS ELLIS (contamination). Env override for A/Bs.
const CFG = process.env.ENGRAM_CONFIG ?? join(RR, `rhelm-config-${CHAR}.json`);
const MODEL = "qwen3.6:35b-a3b-q4_K_M";
const t0 = Date.now();

// PER-CHARACTER ENGRAM_HOME + a correct journal-keeper user.md written from the config.
// The container narrators (day/week/cluster) take identity from loadUserMarkdown
// (ENGRAM_HOME/.engram/user.md); a stale/shared user.md contaminates them with the wrong
// persona (e.g. a leftover "Yu Xiaowei" from LifeBench). Writing it fresh per char fixes it
// and prevents cross-character contamination on the full 10-char run.
const HOME = join(RR, "rhelm-home", CHAR);
const cfg = JSON.parse(readFileSync(CFG, "utf8"));
const uName = cfg?.user?.primary?.name ?? "the user";
const uEmail = cfg?.user?.primary?.email ?? "user@example.com";
mkdirSync(join(HOME, ".engram"), { recursive: true });
writeFileSync(join(HOME, ".engram", "user.md"), `# Journal-keeper: **${uName}**\n\nEmail addresses:\n- ${uEmail}  (primary)\n`);
console.log(`[rhelm-narrate] user.md = ${uName} <${uEmail}>  HOME=${HOME}`);

console.log(`[rhelm-narrate] START char=${CHAR}  DB=${DB}  model=${MODEL}  ${new Date().toISOString()}`);
const child = Bun.spawn(["bun", "scripts/daemon.ts", "--catchup", "1100", "--interval", "999999"], {
  cwd: ".",
  env: {
    ...process.env,
    ENGRAM_DB: DB,
    ENGRAM_CONFIG: CFG,
    ENGRAM_HOME: HOME,
    ENGRAM_TZ: "UTC",
    ENGRAM_ATOM_MODEL: MODEL,
    ENGRAM_MODEL: MODEL,
    ENGRAM_ORCHESTRATOR: "1",
  },
  stdout: "pipe",
  stderr: "inherit",
});

const reader = child.stdout.getReader();
const dec = new TextDecoder();
let buf = "";
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  const s = dec.decode(value);
  process.stdout.write(s);
  buf = (buf + s).slice(-4000);
  if (/catchup_(replay_)?done/i.test(buf)) break;  // the daemon emits `catchup_replay_done` (not `catchup_done`) — match both so this doesn't hang idle after a finished catchup
}
child.kill();
console.log(`\n[rhelm-narrate] catchup_done — DONE in ${((Date.now() - t0) / 60000).toFixed(1)} min  ${new Date().toISOString()}`);
