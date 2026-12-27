// A done child with an empty summary or content must still appear in the parent's `#N` list. If the
// queries in narrator-wrapper.ts (walkCluster, narrateDayRecursive) filtered such children out, the
// parent's narration would leave out that thread without a sign.
//
// A child process runs the real queries against a local HTTP server in place of Ollama. The server
// records each prompt and returns valid narrations, so the test can check the rows of the prompt.
// OLLAMA_HOST is read when ollama-json.ts loads, so it has to be set before the process starts.

import { describe, it, expect, beforeAll } from "bun:test";
import { createServer } from "node:http";

const REPO_ROOT = import.meta.dir + "/../..";

const DAY_COORD = "D-2026-05-22";
const DAY_START = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);

interface ScenarioResult {
  /** Every user-prompt the stub Ollama server received, in arrival order. */
  prompts: string[];
  /** Did the day narration return ok? */
  dayOk: boolean;
  /** state of the day lego after the recursive walk (informational). */
  dayState: string;
}

/** Pick a free localhost port in the PARENT so we can hand it to the child as
 *  OLLAMA_HOST before its module graph (and ollama-json's DEFAULT_HOST) loads. */
async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function runScenario(): Promise<ScenarioResult> {
  const port = await pickFreePort();

  const script = `
    import { Database } from "bun:sqlite";
    import { createServer } from "node:http";
    import { applyOrchestratorSchema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest } from "${REPO_ROOT}/src/clock";
    import { createNarratorWrapper } from "${REPO_ROOT}/src/orchestrator/narrator-wrapper";
    import { getLegoByCoord } from "${REPO_ROOT}/src/orchestrator/lego";
    import { serializeCoord } from "${REPO_ROOT}/src/orchestrator/coord";

    _resetTZForTest();

    const RECORDED = [];

    // Stub Ollama — speaks the /api/chat NDJSON contract callOllamaForGrain
    // expects (stream:true, message.content chunks, final done frame). It
    // parses the #N item count out of the user prompt and emits ONE cited
    // sentence per item so the day/cluster cite validator passes regardless
    // of how many children the loosened gate let through.
    const server = createServer((reqHttp, res) => {
      let body = "";
      reqHttp.on("data", (c) => { body += c; });
      reqHttp.on("end", () => {
        let userMsg = "";
        try {
          const parsed = JSON.parse(body);
          const um = (parsed.messages ?? []).find((m) => m.role === "user");
          userMsg = um ? um.content : "";
        } catch { userMsg = ""; }
        RECORDED.push(userMsg);

        const itemNums = [];
        for (const m of userMsg.matchAll(/^#(\\d+)\\s/gm)) itemNums.push(Number(m[1]));
        const n = itemNums.length || 1;
        const sentences = [];
        for (let i = 1; i <= n; i++) sentences.push("#" + i + " stub sentence " + i + ".");
        const content = JSON.stringify({ summary: "stub summary", sentences });

        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { content }, done: false }) + "\\n");
        res.write(JSON.stringify({
          message: { content: "" },
          done: true,
          eval_count: 10,
          prompt_eval_count: 10,
          load_duration: 0,
        }) + "\\n");
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(${port}, "127.0.0.1", resolve));

    const db = new Database(":memory:");
    applyOrchestratorSchema(db);

    const DAY_COORD = ${JSON.stringify(DAY_COORD)};
    const DAY_START = ${DAY_START};
    const DAY_END = DAY_START + 86400;

    // Day lego (dirty) + its week parent (pending) so propagateUpward is quiet.
    db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts)
                 VALUES (?, 'day', ?, ?, 'dirty', 0, strftime('%s','now'))\`)
      .run(DAY_COORD, DAY_START, DAY_END);
    const WEEK_START = Math.floor(Date.UTC(2026, 4, 17, 0, 0, 0) / 1000);
    db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts)
                 VALUES (?, 'week', ?, ?, 'pending', 0, strftime('%s','now'))\`)
      .run("W-2026-05-17", WEEK_START, WEEK_START + 7 * 86400);

    const insertAtom = db.prepare(\`
      INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count,
                          content, summary, parent_coord, stats, updated_ts)
      VALUES (?, 'atom', ?, ?, 'done', 0, ?, ?, ?, ?, strftime('%s','now'))
    \`);

    // --- CLUSTER-GATE fixture -------------------------------------------------
    // 3 sessions of 6 atoms, 5 min apart, ~3 h between sessions. The 3rd atom of session 1 (idx 8, at
    // 11:35) has an empty summary.
    //
    // 7 single atoms, the 3 groups and the 09:00 marker fill the 11 slots of the day root. So no group
    // can be split into the root, and all three become clusters.
    const SESSION_STARTS = [8 * 3600, 11 * 3600 + 25 * 60, 14 * 3600 + 50 * 60];
    for (let f = 0; f < 7; f++) {
      const fts = DAY_START + 30 * 60 + f * 3600;   // 00:30 .. 06:30, hours apart
      insertAtom.run(
        serializeCoord("atom", fts), fts, fts,
        "filler content " + f, "filler-" + f, DAY_COORD,
        JSON.stringify({ event_ids: [500 + f] }),
      );
    }
    let idx = 0;
    for (const sStart of SESSION_STARTS) {
      for (let i = 0; i < 6; i++) {
        const ts = DAY_START + sStart + i * 300;
        const summ = idx === 8 ? "" : "summary-" + idx;  // atom 8 => empty summary
        insertAtom.run(
          serializeCoord("atom", ts), ts, ts,
          "content for atom " + idx, summ, DAY_COORD,
          JSON.stringify({ event_ids: [idx + 1] }),
        );
        idx++;
      }
    }

    // --- DAY-GATE fixture -----------------------------------------------------
    // One done atom at 09:00 with empty content and a summary of its own. It is a direct child of the
    // day root. The other atoms keep the day's timeline above MIN_TIMELINE_CHARS.
    insertAtom.run(
      serializeCoord("atom", DAY_START + 9 * 3600),
      DAY_START + 9 * 3600, DAY_START + 9 * 3600,
      "",                                  // EMPTY content
      "EMPTY_CONTENT_DAY_MARKER",          // distinctive, non-empty summary
      DAY_COORD,
      JSON.stringify({ event_ids: [999] }),
    );

    // Drive the production narrator wrapper at the day grain — runs the REAL
    // narrateDayRecursive (day gate) + walkCluster (cluster gate), with the
    // productionNarrate hop answered by our stub Ollama server.
    const narrate = createNarratorWrapper();
    const resp = await narrate({ lego: getLegoByCoord(db, DAY_COORD), db });
    const dayAfter = getLegoByCoord(db, DAY_COORD);

    server.close();

    console.log(JSON.stringify({
      prompts: RECORDED,
      dayOk: resp.ok === true,
      dayState: dayAfter ? dayAfter.state : "missing",
    }));
  `;

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") childEnv[k] = v;
  }
  childEnv.ENGRAM_FRACTAL_CLUSTERS = "1";
  childEnv.ENGRAM_TZ = "UTC";
  // CRITICAL: ollama-json.ts captures DEFAULT_HOST at module-init, so the stub
  // host has to be in the child env from the very first import.
  childEnv.OLLAMA_HOST = "http://127.0.0.1:" + port;

  const proc = Bun.spawnSync({
    cmd: ["bun", "-e", script],
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) {
    throw new Error(
      `inclusion-gate subprocess failed (exit ${proc.exitCode})\n` +
        `stdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  const jsonLine = lines[lines.length - 1]!;
  return JSON.parse(jsonLine) as ScenarioResult;
}

/**
 * The prompt of the cluster that holds the 11:xx session: the one whose ITEMS include every row from
 * 11:25 to 11:50. The day prompt has only the cluster's summary. This does not depend on how the
 * clustering groups the other atoms.
 */
function findClusterPrompt(prompts: string[]): string | undefined {
  const SESSION_TIMES = ["11:25", "11:30", "11:35", "11:40", "11:45", "11:50"];
  return prompts.find((p) => {
    const rows = new Set([...p.matchAll(/^#\d+\s+(\d{2}:\d{2})-/gm)].map((m) => m[1]!));
    return SESSION_TIMES.every((t) => rows.has(t));
  });
}

/** The day prompt is the one whose ITEMS rows span multiple hour-windows
 *  (it mixes the inlined session-0 atoms / the 09:00 marker with the two
 *  cluster summaries). */
function findDayPrompt(prompts: string[]): string | undefined {
  return prompts.find((p) => {
    const hours = new Set(
      [...p.matchAll(/^#\d+\s+(\d{2}):\d{2}-/gm)].map((m) => m[1]!),
    );
    return hours.size >= 3;
  });
}

describe("inclusion gates loosened to state='done'", () => {
  let result: ScenarioResult;
  beforeAll(async () => {
    result = await runScenario();
  });

  it("the day-grain narration actually ran (sanity)", () => {
    expect(result.dayOk).toBe(true);
    expect(result.prompts.length).toBeGreaterThan(0);
  });

  it("a done atom with an EMPTY summary still appears as a cluster #N row", () => {
    // All six rows of the session must be there, also 11:35 with the empty summary. The cluster can hold
    // other atoms too.
    const clusterPrompt = findClusterPrompt(result.prompts);
    expect(clusterPrompt).toBeDefined();
    const rows = [...clusterPrompt!.matchAll(/^#\d+\s+(\d{2}:\d{2})-/gm)].map((m) => m[1]!);
    for (const t of ["11:25", "11:30", "11:35", "11:40", "11:45", "11:50"]) {
      expect(rows).toContain(t);
    }
  });

  it("a done child with EMPTY content still appears as a day #N row", () => {
    // The 09:00 atom must appear in the day's ITEMS list with its summary.
    const dayPrompt = findDayPrompt(result.prompts);
    expect(dayPrompt).toBeDefined();
    expect(dayPrompt!).toContain("EMPTY_CONTENT_DAY_MARKER");
  });
});
