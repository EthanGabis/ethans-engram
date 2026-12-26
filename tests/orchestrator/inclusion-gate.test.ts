// Task 2.1 — anti-drop safeguard for the two inclusion gates in
// narrator-wrapper.ts.
//
// THE BUG THIS GUARDS AGAINST:
// The cluster narrator (walkCluster) builds its child-row list from a query
// gated on `summary IS NOT NULL AND summary != ''` (narrator-wrapper.ts
// ~:468-474); the day narrator (narrateDayRecursive) builds its direct-child
// list from a query gated on `content IS NOT NULL AND content != ''`
// (~:357-367). A child lego that reached state='done' but happens to carry an
// EMPTY summary (cluster gate) or EMPTY content (day gate) is SILENTLY DROPPED
// from the parent's `#N` item list — it never reaches the narrator, so the
// parent narration acts as if that thread never happened. Task 2.1 loosens
// BOTH gates to `state='done'` only, so EVERY done child appears as a
// structural row even with an empty summary/content, and adds `?? ""` at the
// cluster body-builder so a now-nullable summary renders cleanly.
//
// WHY A SUBPROCESS (matches tests/orchestrator/narrator-wrapper-day-tree.test.ts):
// `narrator-wrapper.ts` captures `FRACTAL_CLUSTERS = process.env
// .ENGRAM_FRACTAL_CLUSTERS === "1"` at module-init. Bun's `bun test` shares
// the ESM module cache across files, so mutating process.env after another
// test imported the module first does nothing. Each subprocess gets a fresh
// module graph that picks up our env. Likewise `OLLAMA_HOST` is captured at
// `ollama-json.ts` module-init, so it MUST be set in the child env BEFORE the
// subprocess starts (the parent picks a free port and passes it in).
//
// WHY A STUB OLLAMA SERVER (not a NarrateFn stub):
// We need the REAL narrateDayRecursive + walkCluster gate queries to run, and
// to observe the EXACT items string handed to the narrator. createNarratorWrapper
// drives `productionNarrate` (defaultNarrate in service.ts) which POSTs to
// OLLAMA_HOST. The parent allocates a free port; the child stands up a local
// HTTP server on that port that (a) RECORDS each user prompt it receives and
// (b) returns valid, fully-cited NDJSON. The recorded prompts let us assert
// the empty-summary / empty-content done children survive as `#N` rows. This
// keeps the test hermetic — it NEVER contacts a real Ollama (let alone prod).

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
    import { applyV6Schema } from "${REPO_ROOT}/src/orchestrator/schema";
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
    applyV6Schema(db);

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
    // 3 sessions of 6 atoms, 5 min apart intra-session, ~3 h between sessions
    // (mirrors narrator-wrapper-day-tree.test.ts). Atom idx 8 (the 3rd atom of
    // session 1, at 11:35) carries an EMPTY summary — the OLD cluster gate
    // (summary != '') drops it, so the 11:25 cluster prompt would show only 5
    // rows (11:25,11:30,11:40,11:45,11:50) instead of 6.
    //
    // v9 subset-DP note: with spare root slots the optimizer prefers INLINING a
    // 6-atom group over wrapping it (cheaper by one LAYER_COST). 7 lone filler
    // atoms below fill the root to exactly 11 natural children (7 fillers +
    // 3 groups + the 09:00 marker), so inlining any group would blow the ≤11
    // cap — all three groups MUST wrap as clusters, which is the topology this
    // test's assertions are written against.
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
    // A single done atom at 09:00 with EMPTY content but a distinctive summary.
    // It inlines at the day root as a singleton (well separated from every
    // session). The OLD day gate (content != '') drops it from the day's #N
    // list; Task 2.1 keeps it. The other atoms keep the day timeline above
    // MIN_TIMELINE_CHARS so the day always narrates either way.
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

/** The prompt of whichever CLUSTER holds the 11:xx session. Topology-agnostic
 *  (the v9 subset-DP chooses its own grouping): identified as the prompt whose
 *  ITEMS rows include the full 11:25..11:50 run — only that session's direct
 *  parent has those atom rows; the day prompt sees the cluster's stub summary
 *  instead. */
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

describe("inclusion gates loosened to state='done' (Task 2.1 anti-drop)", () => {
  let result: ScenarioResult;
  beforeAll(async () => {
    result = await runScenario();
  });

  it("the day-grain narration actually ran (sanity)", () => {
    expect(result.dayOk).toBe(true);
    expect(result.prompts.length).toBeGreaterThan(0);
  });

  it("a done atom with an EMPTY summary still appears as a cluster #N row", () => {
    // The cluster holding the 11:xx session contains the empty-summary atom at
    // 11:35. Under the OLD gate (summary != '') that row is silently dropped
    // from the cluster prompt; under Task 2.1 all SIX session rows appear,
    // including 11:35. Subset assertion — the v9 subset-DP may legitimately
    // put other neighbors in the same cluster; the GATE is what's under test,
    // not the topology.
    const clusterPrompt = findClusterPrompt(result.prompts);
    expect(clusterPrompt).toBeDefined();
    const rows = [...clusterPrompt!.matchAll(/^#\d+\s+(\d{2}:\d{2})-/gm)].map((m) => m[1]!);
    for (const t of ["11:25", "11:30", "11:35", "11:40", "11:45", "11:50"]) {
      expect(rows).toContain(t);
    }
  });

  it("a done child with EMPTY content still appears as a day #N row", () => {
    // The 09:00 empty-content atom must surface in the day's ITEMS list by its
    // distinctive summary. Under the OLD gate (content != '') it is dropped.
    const dayPrompt = findDayPrompt(result.prompts);
    expect(dayPrompt).toBeDefined();
    expect(dayPrompt!).toContain("EMPTY_CONTENT_DAY_MARKER");
  });
});
