#!/usr/bin/env bun
// rhelm-eval.ts — RHELM eval, apples-to-apples vs Mem0. A gpt-4o reader DRIVES the engram CLI
// (agentic — engram's product, like the MemGPT family) over the narrated RHELM character DB →
// answer → RHELM's STANDARD judge (gpt-4o, accuracy 0/1) → per-question-type scoring.
//
// Metric (per RHELM evaluation/rag_benchmark.py): "Avg" = flat PER-QUESTION mean over all scored
// questions (accuracy_average = sum(llm_accuracy)/len). Per-category is a BREAKDOWN, not the headline.
// (Verified vs the repo + numerically: published Avgs ≠ mean-of-7, e.g. Mem0 mean-of-7=26.0 vs Avg 28.9.)
// question_date is a HARD CUTOFF — the reader may only use memory BEFORE it (RHELM filters
// context to date < question_date); the engram tool here blocks reads of dates >= question_date.
//
//   N=10 CONCURRENCY=2 bun benchmark/rhelm/rhelm-eval.ts            # smoke
//   N=9999 CONCURRENCY=4 bun benchmark/rhelm/rhelm-eval.ts          # full (158 Qs for Ellis)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

// Provenance rules: repo derived not hardcoded; models pinned to DATED
// snapshots (alias drift is unverifiable retroactively); every run gets its OWN output dir that
// FAILS if it exists (append-only history — the trace-overwrite bug that cost runs 1-2 their
// transcripts can never recur); run-meta.json + per-row provenance stamp what produced each row.
const REPO = process.env.RHELM_REPO ?? join(import.meta.dir, "..", "..");
const CHAR = process.env.RHELM_CHAR ?? "David_R._Ellis";
// Reader/judge split: the reader model is the experiment variable; the judge stays pinned gpt-4o
// so scores remain comparable across reader swaps. RHELM_MODEL survives as the reader fallback.
const READER_MODEL = process.env.RHELM_READER_MODEL ?? process.env.RHELM_MODEL ?? "gpt-4o-2024-11-20"; // pinned snapshot, never the alias
const JUDGE_MODEL = process.env.RHELM_JUDGE_MODEL ?? "gpt-4o-2024-11-20"; // pinned snapshot, never the alias
const N = Number(process.env.N ?? 9999);
const START = Number(process.env.START ?? 0);
const CONC = Number(process.env.CONCURRENCY ?? 2);
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 6);
const ENGRAM_CAP = Number(process.env.ENGRAM_CAP ?? 40000); // chars of engram output served per tool call (see CAP AUDIT 2026-07-04: 40000 ≈ 10k tok/result keeps >22% context headroom even at 3.5 chars/tok; 48000 dips under 15% there)
const KEY = process.env.OPENAI_API_KEY ?? "";
const RUN_ID = process.env.RHELM_RUN ?? `run-${CHAR}-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;
const OUT = process.env.RHELM_OUT ?? join(REPO, "benchmark", "rhelm", "runs", RUN_ID);
if (!process.env.RHELM_OUT) {
  if (existsSync(OUT)) { console.error(`[rhelm-eval] run dir exists: ${OUT} — refusing to overwrite (append-only history; pass RHELM_RUN=<new-id>)`); process.exit(1); }
  mkdirSync(OUT, { recursive: true });
}
const QA_PATH = process.env.RHELM_QA ?? join(homedir(), ".engram-rag-pilot", "rhelm", "data", "QA_final", `low_score_qa_${CHAR}_all_validated.jsonl`);
const SANDBOX_ENV = {
  ENGRAM_DB: process.env.RHELM_DB ?? join(homedir(), ".engram-rag-pilot", `rhelm-${CHAR}.db`),
  // per-character config (rhelm-genconfig.ts) — the shared rhelm-config.json carries Ellis's identity only
  ENGRAM_CONFIG: process.env.ENGRAM_CONFIG ?? join(homedir(), ".engram-rag-pilot", `rhelm-config-${CHAR}.json`),
  ENGRAM_HOME: join(homedir(), ".engram-rag-pilot", "rhelm-home", CHAR),
  ENGRAM_TZ: "UTC",
};
const PRICE_IN = 2.5 / 1e6, PRICE_OUT = 10.0 / 1e6;   // gpt-4o ($/token)
// RHELM categories: question_type → leaderboard column
const CAT: Record<string, string> = { fact: "FC", temporal: "TP", aggregation: "AG", hallucination: "HL", misleading: "MI", attachment: "EX", mixed: "MX" };
const CATS = ["FC", "TP", "AG", "HL", "MI", "EX", "MX"];
// Mem0 published (README): with-external row + Avg
const MEM0_WITH: Record<string, number> = { FC: 46.4, TP: 29.2, AG: 27.1, HL: 10.2, MI: 3.1, EX: 31.3, MX: 35.7 };
const MEM0_WITH_AVG = 28.9;
const TRACE_MD = join(OUT, `rhelm-eval-${CHAR}-traces.md`);
const RESULTS = join(OUT, `rhelm-eval-${CHAR}-results.jsonl`);

// RHELM standard judge (verbatim from evaluation/rag_benchmark.py; all 7 types use it)
const JUDGE_PROMPT = `You are an expert evaluator assessing an AI assistant's answer against a reference answer.

Question: {question}
Expected Answer: {expected}
AI Assistant's Answer: {predicted}

Please evaluate the AI assistant's answer on the following criteria:

### Accuracy (0 or 1)
- **1 (Correct)**: The assistant's answer is correct as expected.
- **0 (Incorrect)**: The assistant's answer contradicts the expected answer.

### Overall Quality (0-10)
- **9-10**: Accurate, complete, well-structured, and directly addresses the question.
- **7-8**: Accurate with minor omissions or slightly verbose.
- **5-6**: Partially correct; contains some relevant information but misses key points.
- **3-4**: Mostly incorrect but shows some understanding of the topic.
- **1-2**: Almost entirely wrong or irrelevant.
- **0**: Completely wrong, refuses to answer, or is incoherent.

Provide your evaluation in the following JSON format:
{
    "accuracy_score": [0 or 1],
    "overall_score": [0-10]
}

Only respond with valid JSON, no other text.`;

const SKILL = readFileSync(process.env.RHELM_SKILL ?? join(REPO, "SKILL.md"), "utf8");
// Read-only serving: everything below the WRITE-ACCESS marker is write-back doctrine the reader
// can't use (write verbs are disabled here) — pure context pollution. If the marker is absent,
// split()[0] is the whole file, so this degrades to serving the full SKILL with no special casing.
const SKILL_SERVED = SKILL.split("<!-- WRITE-ACCESS ONLY BELOW")[0]!.trimEnd();
function readerSys(questionDate: string): string {
  return `You answer questions that ${CHAR.replace(/_/g, " ")} asks about their own life, using ONLY their personal engram memory (conversations with an assistant, emails, and documents). You reach it through the \`engram\` tool: pass an engram command (everything AFTER the word "engram") and receive its output.

TODAY IS ${questionDate}. Only use memory from BEFORE today — disregard anything dated on or after today.
You have up to ${MAX_TURNS} engram tool calls for this question — using them on more angles is free within that budget.

Below is engram's OWN usage guide — follow it to navigate the memory:

═══════════════ ENGRAM USAGE GUIDE (verbatim SKILL.md) ═══════════════
${SKILL_SERVED}
══════════════════════════════════════════════════════════════════════

ANSWER FORMAT: a short, specific, factual answer based ONLY on what you find in the memory. Before answering: approach the question from at least two angles (a rephrased search with different words, or a read of the date the question points at), and prefer what ACTUALLY happened over what was planned, suggested, or evaluated. Say the memory has nothing only after the named day or period itself has been read deep and come back silent.`;
}

const TOOL = {
  type: "function", name: "engram",
  description: "Run an engram command against the user's memory and return its output. Pass the command WITHOUT the leading word \"engram\" — e.g. `7.1.2024 30k` (deep-read a day — the first move when the question names a date or period), `find \"topic\"` (short find — 2-4 words), `find \"topic\" 1.2024` (month-scoped find), `7.1.2024.9.3` (drill a coordinate). If a search comes back cold, rephrase with different words or read the named date — don't answer from a miss.",
  parameters: { type: "object", properties: { command: { type: "string", description: "the engram command, e.g. 7.1.2024 30k  |  find \"topic\"  |  find \"topic\" 1.2024  |  7.1.2024.9.3" } }, required: ["command"] },
};

// ALLOWLIST, not blocklist (2026-07-04 incident: the reader parroted a question's own word as a
// destructive CLI verb missing from the old blocklist, and the CLI renamed the index DB away
// mid-run). Only read verbs and tree addresses pass; everything else is refused by default.
const READ_VERBS = new Set(["find", "search", "today", "yesterday", "this-week", "last-week", "week", "day", "session", "sessions", "prev", "next", "subject", "subjects", "raw", "events", "list", "snapshot", "stats", "coverage", "status", "skill", "help"]);
const ADDR_RE = /^(W\.)?\d{1,2}\.\d{1,2}\.\d{4}(\.\w+)*$|^\d{1,2}\.\d{4}$/; // day/week/coord/month addresses
function parseCmd(cmd: string): string[] { return (String(cmd).match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, "")); }
function engram(command: string, cutoffTs: number): string {
  const argv = parseCmd(command);
  if (argv.length === 0) return "(empty command)";
  const v = argv[0]!.toLowerCase();
  if (!READ_VERBS.has(v) && !ADDR_RE.test(argv[0]!)) return "(read-only in this benchmark — only reads and addresses are available)";
  // ENGRAM_NOW pins engram's clock to the question date → engram itself clips EVERY read
  // (find/search/day/week/month/nav) to memory strictly before it (the "time machine").
  const r = spawnSync("bun", ["src/cli/index.ts", ...argv], { cwd: REPO, env: { ...process.env, ...SANDBOX_ENV, ENGRAM_NOW: String(cutoffTs) }, encoding: "utf8", maxBuffer: 30e6, timeout: 60000 });
  let out = (r.stdout ?? "").trim();
  if (!out) out = r.stderr ? "(error) " + r.stderr.trim().slice(0, 400) : "(no output)";
  return out;
}
// Shared by BOTH serving sites (trace + function_call_output): an over-cap result is cut WITH an
// explicit marker so the reader KNOWS its view is partial (a silent cut reads as complete output).
function capServe(res: string): string {
  return res.length > ENGRAM_CAP ? res.slice(0, ENGRAM_CAP) + "\n…[truncated: " + (res.length - ENGRAM_CAP) + " more characters — drill a child address for the rest]" : res;
}

async function callOpenAI(body: any, tries = 12): Promise<any> {
  // Rate-limit-hardened: long backoff (caps ~90s) so a TPM burst is RIDDEN OUT rather than
  // returned as an error that gets counted as a wrong answer. 429 honors Retry-After when present.
  const backoff = (i: number, retryAfter?: number) => Bun.sleep(retryAfter ? retryAfter * 1000 : Math.min(90000, 1500 * 2 ** i));
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch("https://api.openai.com/v1/responses", { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (r.status === 429) { if (i < tries - 1) { await backoff(i, Number(r.headers.get("retry-after")) || undefined); continue; } return { __err: "rate-limit (429)" }; }
      const j = (await r.json()) as any;
      if (j.error) { if (i < tries - 1) { await backoff(i); continue; } return { __err: j.error.message }; }
      return j;
    } catch (e: any) { if (i < tries - 1) { await backoff(i); continue; } return { __err: String(e) }; }
  }
}
function outText(resp: any): string {
  if (resp.output_text) return resp.output_text;
  const msgs = (resp.output ?? []).filter((o: any) => o.type === "message");
  return msgs.flatMap((m: any) => (m.content ?? []).filter((c: any) => c.type === "output_text").map((c: any) => c.text)).join("").trim();
}
function usageOf(resp: any) { const u = resp.usage ?? {}; return { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0 }; }

async function reader(question: string, questionDate: string, cutoffTs: number) {
  const trace: any[] = []; let memChars = 0; const tok = { in: 0, out: 0 }; let modelSeen = "";
  const sys = readerSys(questionDate);
  let resp = await callOpenAI({ model: READER_MODEL, instructions: sys, input: question, tools: [TOOL], tool_choice: "auto", max_output_tokens: 4000 });
  for (let turn = 0; turn <= MAX_TURNS; turn++) {
    if (resp.__err) return { answer: "(api-error) " + resp.__err, trace, tok, memChars, turns: turn, model: modelSeen };
    modelSeen ||= resp.model ?? ""; // the API's ECHOED model = the resolved snapshot that actually served the request
    const u = usageOf(resp); tok.in += u.in; tok.out += u.out;
    const calls = (resp.output ?? []).filter((o: any) => o.type === "function_call");
    if (!calls.length) return { answer: outText(resp) || "Unable to answer", trace, tok, memChars, turns: turn + 1, model: modelSeen };
    const outputs: any[] = [];
    for (const c of calls) {
      let a: any = {}; try { a = JSON.parse(c.arguments); } catch {}
      const res = engram(a.command ?? a.value ?? "", cutoffTs);
      memChars += res.length;
      const served = capServe(res);
      trace.push({ cmd: a.command ?? a.value ?? "", result: served });
      outputs.push({ type: "function_call_output", call_id: c.call_id, output: served });
    }
    const force = turn >= MAX_TURNS - 1;
    resp = await callOpenAI({ model: READER_MODEL, previous_response_id: resp.id, input: force ? [...outputs, { role: "user", content: "Search budget used up. Give your FINAL answer NOW from what you found — no more tool calls." }] : outputs, tools: [TOOL], tool_choice: force ? "none" : "auto", max_output_tokens: 4000 });
  }
  if (!resp.__err) { const u = usageOf(resp); tok.in += u.in; tok.out += u.out; }
  return { answer: outText(resp) || "Unable to answer", trace, tok, memChars, turns: MAX_TURNS, model: modelSeen };
}

async function judge(question: string, expected: string, predicted: string) {
  const p = JUDGE_PROMPT.replace("{question}", question).replace("{expected}", expected).replace("{predicted}", predicted);
  // temperature 0 = deterministic-as-possible grading (MT-Bench norm); reader stays API-default (§A3)
  const resp = await callOpenAI({ model: JUDGE_MODEL, input: p, max_output_tokens: 800, temperature: 0 });
  if (resp.__err) return { acc: 0, overall: 0, raw: "api-error " + resp.__err, tok: { in: 0, out: 0 }, model: "" };
  const txt = outText(resp); const u = usageOf(resp);
  let acc = 0, overall = 0;
  try { const j = JSON.parse(txt.match(/\{[\s\S]*\}/)?.[0] ?? "{}"); acc = Number(j.accuracy_score) >= 0.5 ? 1 : 0; overall = Number(j.overall_score) || 0; } catch {}
  return { acc, overall, raw: txt.replace(/\s+/g, " ").slice(0, 200), tok: { in: u.in, out: u.out }, model: resp.model ?? "" };
}

// ---- load QA (JSONL) ----
const qaAll = readFileSync(QA_PATH, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const qa = qaAll.slice(START, START + N);

// ---- provenance: run-meta.json (DD §A2 — lm-eval-harness/HELM norm: version-pin INTO the artifact) ----
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const git = (args: string[]) => spawnSync("git", args, { cwd: REPO, encoding: "utf8" }).stdout.trim();
const dbPath = SANDBOX_ENV.ENGRAM_DB; const dbStat = statSync(dbPath);
const RUN_META = {
  run_id: RUN_ID, started: new Date().toISOString(),
  harness_commit: git(["rev-parse", "HEAD"]), harness_dirty: git(["status", "--porcelain", "-uno"]).length > 0,
  skill_path: join(REPO, "SKILL.md"), skill_sha256: sha(readFileSync(join(REPO, "SKILL.md"))), skill_served_sha256: sha(SKILL_SERVED),
  qa_path: QA_PATH, qa_sha256: sha(readFileSync(QA_PATH)),
  judge_prompt_sha256: sha(JUDGE_PROMPT),
  db_path: dbPath, db_sha256: sha(readFileSync(dbPath)), db_bytes: dbStat.size, db_mtime: dbStat.mtime.toISOString(),
  reader_model_requested: READER_MODEL, judge_model_requested: JUDGE_MODEL, judge_temperature: 0,
  max_turns: MAX_TURNS, engram_cap: ENGRAM_CAP, concurrency: CONC,
  character: CHAR, n_questions: qa.length, with_external: true,
  notes: "seed unsupported on /v1/responses; reader at API-default sampling; variance handled by n>=2 runs + CI",
};
writeFileSync(join(OUT, "run-meta.json"), JSON.stringify(RUN_META, null, 2) + "\n");
console.log(`[rhelm-eval] run=${RUN_ID} char=${CHAR} questions=${qa.length} (of ${qaAll.length})  reader=${READER_MODEL} judge=${JUDGE_MODEL} conc=${CONC}`);
console.log(`[rhelm-eval] out=${OUT}\n[rhelm-eval] db=${dbPath} (${(dbStat.size / 1e6).toFixed(0)}MB)\n[rhelm-eval] commit=${RUN_META.harness_commit.slice(0, 7)}${RUN_META.harness_dirty ? " ⚠DIRTY" : ""} · est cost ≈ $${(qa.length * 0.07).toFixed(2)}`);
if (RUN_META.harness_dirty) console.log(`[rhelm-eval] ⚠ tracked files modified — this run cannot enter the DD package (commit first)`);
if (!existsSync(TRACE_MD) || START === 0) writeFileSync(TRACE_MD, `# rhelm-eval traces — ${CHAR} (reader ${READER_MODEL} · judge ${JUDGE_MODEL}) — ${RUN_ID}\n\n`);

const agg: Record<string, { n: number; acc: number; overall: number }> = {};
let totIn = 0, totOut = 0, done = 0, errCount = 0;

async function runOne(q: any) {
  const qtype = String(q.question_type ?? "?"); const col = CAT[qtype] ?? "?";
  const qdate = String(q.question_date ?? "9999-12-31");
  const cutoffTs = (() => { const m = qdate.match(/(\d{4})-(\d{2})-(\d{2})/); return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) / 1000 : 9e15; })();
  let r = await reader(q.question, qdate, cutoffTs);
  // QUESTION-LEVEL RETRY (2026-06-30): an (api-error) is infra rate-limit noise, NOT an engram
  // miss. The per-call backoff rides out short bursts; this rides out a sustained TPM window by
  // re-running the WHOLE question after a cooldown, so every question lands a real score (158/158,
  // no drops). Up to 6× with a 20s cooldown — after which a persistent error is a genuine outage.
  for (let qt = 0; qt < 6 && /^\(api-error\)/.test(r.answer); qt++) { await Bun.sleep(20000); r = await reader(q.question, qdate, cutoffTs); }
  const err = /^\(api-error\)/.test(r.answer);  // ~never after the retry loop above; still excluded if it persists
  const j = err ? { acc: 0, overall: 0, raw: "(skipped — api error)", tok: { in: 0, out: 0 } } : await judge(q.question, String(q.answer ?? ""), r.answer);
  totIn += r.tok.in + j.tok.in; totOut += r.tok.out + j.tok.out;
  if (err) errCount++;
  else { (agg[col] ??= { n: 0, acc: 0, overall: 0 }); agg[col].n++; agg[col].acc += j.acc; agg[col].overall += j.overall; done++; }
  console.log(`${err ? "⚠ ERR" : j.acc ? "✅" : "❌"} [${col}] ${String(q.id).slice(0, 16)}${err ? "  rate-limit — NOT counted" : ` gold="${String(q.answer).slice(0, 34)}" → "${r.answer.slice(0, 44)}" | ${r.turns}t`}`);
  let md = `\n## ${q.id} [${col}/${qtype}]  acc=${j.acc} overall=${j.overall}\n**Q (asof ${qdate}):** ${q.question}\n\n**Gold:** ${q.answer}\n\n**Answer:** ${r.answer}\n\n**Judge:** ${j.raw}\n\n**Trace (${r.turns}t):**\n`;
  // log the FULL reader-view per command (t.result is already capped via capServe in reader()).
  // The old `.slice(0, 700)` truncated the LOG only — it misled a failure-analysis pass into reading
  // a cut-off note as "engram truncated storage" when the reader had actually seen the whole thing.
  for (const t of r.trace) md += `- \`${t.cmd}\` →\n  > ${String(t.result).replace(/\n/g, "\n  > ")}\n`;
  appendFileSync(TRACE_MD, md);
  appendFileSync(RESULTS, JSON.stringify({ id: q.id, qtype, col, gold: q.answer, answer: r.answer, acc: j.acc, overall: j.overall, turns: r.turns, err, run_id: RUN_ID, ts: new Date().toISOString(), qdate, reader_model: (r as any).model || "", judge_model: (j as any).model || "" }) + "\n");
}

const queue = [...qa];
async function worker() { while (queue.length) { const q = queue.shift(); if (q) await runOne(q); } }
const t0 = Date.now();
await Promise.all(Array.from({ length: CONC }, worker));

// ---- scoreboard: Avg = PER-QUESTION mean (RHELM official metric); per-category is the breakdown ----
const cost = totIn * PRICE_IN + totOut * PRICE_OUT;
console.log(`\n═══════ RHELM vs Mem0 (with-external) · ${CHAR} · n=${done} (${errCount} api-err excluded) · ${((Date.now() - t0) / 60000).toFixed(1)}min ═══════`);
console.log(`cat   n   engram%   Mem0%    Δ`);
let catScores: number[] = [];
for (const col of CATS) {
  const a = agg[col]; if (!a) { console.log(`${col.padEnd(4)}  (none)`); continue; }
  const pct = (a.acc / a.n) * 100; catScores.push(pct); const d = pct - (MEM0_WITH[col] ?? 0);
  console.log(`${col.padEnd(4)} ${String(a.n).padStart(3)}  ${pct.toFixed(1).padStart(6)}  ${(MEM0_WITH[col] ?? 0).toFixed(1).padStart(6)}  ${(d >= 0 ? "+" : "") + d.toFixed(1)}`);
}
const totAcc = CATS.reduce((s, c) => s + (agg[c]?.acc ?? 0), 0);
const totQ = CATS.reduce((s, c) => s + (agg[c]?.n ?? 0), 0);
const avg = totQ ? (100 * totAcc) / totQ : 0;   // RHELM headline = per-question mean (NOT mean-of-cats)
console.log(`──────────────────────────────────────`);
console.log(`AVG (per-question, RHELM metric): engram ${avg.toFixed(1)}%  vs Mem0 ${MEM0_WITH_AVG}%  → ${(avg - MEM0_WITH_AVG >= 0 ? "+" : "") + (avg - MEM0_WITH_AVG).toFixed(1)}`);
console.log(`COST $${cost.toFixed(2)} ($${(cost / Math.max(1, done)).toFixed(3)}/Q)  ·  projected full ${qaAll.length}Q ≈ $${(cost / Math.max(1, done) * qaAll.length).toFixed(2)}`);
console.log(`TOKENS  in ${totIn.toLocaleString()} · out ${totOut.toLocaleString()} · ${Math.round((totIn + totOut) / Math.max(1, done)).toLocaleString()} tok/Q (in ${Math.round(totIn / Math.max(1, done)).toLocaleString()} · out ${Math.round(totOut / Math.max(1, done)).toLocaleString()}) [reader+judge]`);
console.log(`traces → ${TRACE_MD}`);
