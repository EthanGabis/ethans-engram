// The journal-keeper's identity must reach the USER block of the cluster, day and week prompts. Each
// grain has its own call site in narrator-wrapper.ts, so each one has its own assertion. The atom path
// gets the identity through opts.user and is not covered here.
//
// A child process runs the real wrapper against a local HTTP server in place of Ollama. The server
// counts the `#N` items of each prompt and returns one cited sentence per item, so the validation passes
// on the first attempt and the parent prompts follow. Prompts are assigned to a grain by the first
// words of the system prompt, not by the order of the calls. A second scenario seeds a week with a done
// day.
// container narrators actually sent — exactly the surface this task fixes.

import { describe, it, expect, beforeAll } from "bun:test";

const REPO_ROOT = import.meta.dir + "/../..";

const JOURNAL_KEEPER = "Ethan Gabis";
const PRIMARY_EMAIL = "ethan@example.com";

// 14 atoms, 60 seconds apart. With up to 11 atoms the day root would hold them all and no cluster
// prompt would be sent. With 14 the limit of 11 children forces one cluster of 10; the day then has
// that cluster and 4 single atoms.
const DAY_COORD = "D-2026-05-22";
const DAY_START = Math.floor(Date.UTC(2026, 4, 22, 0, 0, 0) / 1000);
const DAY_END = DAY_START + 86400;
const ATOM_BASE_SEC = 9 * 3600; // 09:00 local (UTC) within the day
const ATOM_COUNT = 14;
const ATOM_STEP_SEC = 60;

// Week window — generously spans the day so buildTimelineForGrain('week')
// finds the done day child by its start_ts. The exact week coord is computed
// inside the subprocess via serializeCoord('week', DAY_START).
const WEEK_START = DAY_START - 6 * 86400;
const WEEK_END = DAY_START + 86400;

/** One captured /api/chat call: which grain (by system opener) + whether its
 *  USER block carried the journal-keeper name. */
interface CapturedCall {
  grain: "atom" | "cluster" | "day" | "week" | "unknown";
  userHasName: boolean;
  itemCount: number;
  userHead: string;
}

interface ScenarioResult {
  calls: CapturedCall[];
  /** True iff the day-recursive scenario's day narrate returned ok. */
  dayRespOk: boolean;
  /** True iff the week scenario's narrate returned ok. */
  weekRespOk: boolean;
}

function runScenario(): ScenarioResult {
  const script = `
    import { Database } from "bun:sqlite";
    import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import * as http from "node:http";
    import { applyV7Schema } from "${REPO_ROOT}/src/orchestrator/schema";
    import { _resetTZForTest } from "${REPO_ROOT}/src/clock";
    import { _resetConfigCacheForTest } from "${REPO_ROOT}/src/config";
    import { serializeCoord } from "${REPO_ROOT}/src/orchestrator/coord";

    // ---- Seed identity via ENGRAM_CONFIG (loadUserMarkdown → getUserIdentity
    //      → loadConfig().user.primary). ENGRAM_HOME points at a dir with NO
    //      user.md override, so loadUserMarkdown falls through to the rendered
    //      identity, which embeds the name in "# Journal-keeper: **<name>**". ----
    const tmpHome = mkdtempSync(join(tmpdir(), "engram-uc-home-"));
    mkdirSync(join(tmpHome, ".engram"), { recursive: true });
    const cfgPath = join(tmpHome, ".engram", "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      user: { primary: { email: ${JSON.stringify(PRIMARY_EMAIL)}, name: ${JSON.stringify(JOURNAL_KEEPER)} }, timezone: "UTC" },
      model: "qwen3:8b",
      ollama_host: "http://127.0.0.1:11434",
      sources: {},
    }));
    process.env.ENGRAM_CONFIG = cfgPath;
    process.env.ENGRAM_HOME = tmpHome;
    _resetConfigCacheForTest();

    const NAME = ${JSON.stringify(JOURNAL_KEEPER)};

    // ---- Grain attribution from the SYSTEM prompt's grain-identity opener.
    //      Each NOTE block opens with a distinct phrase (see src/narrate/
    //      <grain>-prompt.ts). We tag by substring — NOT by call order, so a
    //      retry can never be mislabeled. ----
    const grainOf = (system) => {
      // Opener wording: "You are naming a CLUSTER" (was "summarizing a CLUSTER"
      // before the 2026-06-02 prompt-quality patch / b8ab1e4 — anchor-don't-
      // inventory rewrite). Match the current cluster opener.
      if (system.includes("naming a CLUSTER")) return "cluster";
      if (system.includes("operating at the DAY grain")) return "day";
      if (system.includes("operating at the WEEK grain")) return "week";
      if (system.includes("operating at the ATOM grain")) return "atom";
      return "unknown";
    };

    // ---- Count items the way production's countItems does: the leading
    //      "#N " lines in the ITEMS section of the USER prompt. We slice after
    //      "ITEMS:\\n" so the "# Journal-keeper:" line (which starts "# ", not
    //      "#N ") and any CONTEXT block don't get miscounted. ----
    const itemsOf = (user) => {
      const idx = user.indexOf("ITEMS:\\n");
      const body = idx >= 0 ? user.slice(idx + "ITEMS:\\n".length) : user;
      const stop = body.indexOf("\\n\\nCONTEXT:");
      const items = stop >= 0 ? body.slice(0, stop) : body;
      return (items.match(/^#\\d+ /gm) ?? []).length;
    };

    // ---- Faithful Ollama stub: cite-complete narration so validateCites
    //      passes on attempt 1 (one "#k ..." sentence per item). This lets the
    //      cluster narration SUCCEED → upsert done → the DAY prompt fires. ----
    const captured = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let system = "", user = "";
        try {
          const parsed = JSON.parse(body);
          const sys = (parsed.messages || []).find((m) => m.role === "system");
          const usr = (parsed.messages || []).find((m) => m.role === "user");
          system = sys ? sys.content : "";
          user = usr ? usr.content : "";
        } catch { /* leave blank → unknown grain, 0 items */ }

        const grain = grainOf(system);
        const n = Math.max(1, itemsOf(user));
        captured.push({
          grain,
          userHasName: user.includes(NAME),
          itemCount: itemsOf(user),
          userHead: user.slice(0, 240),
        });

        // One cite-complete sentence per item → exact #1..#N partition.
        const sentences = [];
        for (let k = 1; k <= n; k++) sentences.push("#" + k + " the journal-keeper did the work");
        const narration = JSON.stringify({
          summary: "the journal-keeper made progress across the window",
          sentences,
        });
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        // Single NDJSON line with done:true so the client settles immediately.
        res.end(JSON.stringify({ message: { content: narration }, done: true, eval_count: 9, prompt_eval_count: 99, load_duration: 0 }) + "\\n");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    process.env.OLLAMA_HOST = "http://127.0.0.1:" + port;

    // Import the wrapper AFTER env is set so its FRACTAL_CLUSTERS capture +
    // ollama host resolve correctly.
    const { createNarratorWrapper } = await import("${REPO_ROOT}/src/orchestrator/narrator-wrapper");
    const { getLegoByCoord } = await import("${REPO_ROOT}/src/orchestrator/lego");

    _resetTZForTest();
    const db = new Database(":memory:");
    applyV7Schema(db);

    const DAY_COORD = ${JSON.stringify(DAY_COORD)};
    const DAY_START = ${DAY_START};
    const DAY_END = ${DAY_END};
    const ATOM_BASE_SEC = ${ATOM_BASE_SEC};
    const ATOM_COUNT = ${ATOM_COUNT};
    const ATOM_STEP_SEC = ${ATOM_STEP_SEC};
    const WEEK_START = ${WEEK_START};
    const WEEK_END = ${WEEK_END};

    const narrate = createNarratorWrapper();

    // ========================================================================
    // Scenario A — day-recursive: a dirty day with 14 done atoms in one tight
    // 60s-apart burst. The DP forces ONE internal sub-cluster (4 loose leaves
    // + 1 cluster of 10) under the day root, so the CLUSTER prompt fires once
    // and the DAY prompt fires once (5 direct children). See the ATOM_COUNT
    // comment in the parent for why ≤11 atoms produce ZERO cluster prompts.
    // ========================================================================
    db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts)
                 VALUES (?, 'day', ?, ?, 'dirty', 0, strftime('%s','now'))\`)
      .run(DAY_COORD, DAY_START, DAY_END);

    const insertAtom = db.prepare(\`
      INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count,
                          content, summary, parent_coord, stats, updated_ts)
      VALUES (?, 'atom', ?, ?, 'done', 0, ?, ?, ?, ?, strftime('%s','now'))
    \`);
    for (let i = 0; i < ATOM_COUNT; i++) {
      const ts = DAY_START + ATOM_BASE_SEC + i * ATOM_STEP_SEC; // tight burst
      const coord = serializeCoord("atom", ts);
      insertAtom.run(
        coord, ts, ts,
        \`content for atom #\${i} at ts=\${ts}\`,
        \`summary-\${i}\`,
        DAY_COORD,
        JSON.stringify({ event_ids: [i + 1] }),
      );
    }

    const dayLego = getLegoByCoord(db, DAY_COORD);
    const dayResp = await narrate({ lego: dayLego, db });

    // ========================================================================
    // Scenario B — week: a dirty week lego with one done DAY child in window.
    // The week grain goes through the legacy buildTimelineForGrain +
    // productionNarrate path (narrateNonAtom), firing the week site. We seed a
    // SEPARATE done day so buildTimelineForGrain('week') has a real child to
    // render into the ITEMS list.
    // ========================================================================
    const WEEK_COORD = serializeCoord("week", DAY_START);
    const WEEK_DAY_COORD = "D-2026-05-18"; // a distinct done day inside the week
    const WEEK_DAY_START = WEEK_START + 2 * 86400;
    const WEEK_DAY_END = WEEK_DAY_START + 86400;

    db.prepare(\`INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count, updated_ts)
                 VALUES (?, 'week', ?, ?, 'dirty', 0, strftime('%s','now'))\`)
      .run(WEEK_COORD, WEEK_START, WEEK_END);

    db.prepare(\`
      INSERT INTO legos (coord, grain, start_ts, end_ts, state, retry_count,
                          content, summary, parent_coord, updated_ts)
      VALUES (?, 'day', ?, ?, 'done', 0, ?, ?, ?, strftime('%s','now'))
    \`).run(
      WEEK_DAY_COORD, WEEK_DAY_START, WEEK_DAY_END,
      "The journal-keeper shipped the parser refactor and reviewed two PRs.",
      "shipped the parser refactor and reviewed two PRs",
      WEEK_COORD,
    );

    const weekLego = getLegoByCoord(db, WEEK_COORD);
    const weekResp = await narrate({ lego: weekLego, db });

    await new Promise((resolve) => server.close(resolve));

    console.log(JSON.stringify({
      calls: captured,
      dayRespOk: dayResp.ok === true,
      weekRespOk: weekResp.ok === true,
    }));
  `;

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") childEnv[k] = v;
  }
  childEnv.ENGRAM_FRACTAL_CLUSTERS = "1";
  childEnv.ENGRAM_TZ = "UTC";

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
      `narrator-wrapper-usercontext subprocess failed (exit ${proc.exitCode})\n` +
        `stdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  const jsonLine = lines[lines.length - 1]!;
  return JSON.parse(jsonLine) as ScenarioResult;
}

// Helper: the USER blocks captured for a given grain.
function callsForGrain(result: ScenarioResult, grain: CapturedCall["grain"]): CapturedCall[] {
  return result.calls.filter((c) => c.grain === grain);
}

describe("narrator-wrapper threads journal-keeper identity to EVERY container narrator", () => {
  let result: ScenarioResult;
  beforeAll(() => {
    result = runScenario();
  });

  it("fires each container grain at least once (cluster + day + week)", () => {
    // Grain is attributed by the SYSTEM prompt's identity opener, so these are
    // real per-grain counts — a retry cannot inflate or mislabel them.
    expect(callsForGrain(result, "cluster").length).toBeGreaterThanOrEqual(1);
    expect(callsForGrain(result, "day").length).toBeGreaterThanOrEqual(1);
    expect(callsForGrain(result, "week").length).toBeGreaterThanOrEqual(1);
  });

  it("succeeds first-try at the cluster grain (faithful stub → no wasted retries)", () => {
    // With a cite-complete stub the cluster narration passes validateCites on
    // attempt 1, so the day prompt actually fires. If the cluster grain fired
    // more than once it means coverage failed and the validator retried — the
    // exact defect the faithful stub removes.
    expect(callsForGrain(result, "cluster").length).toBe(1);
    expect(result.dayRespOk).toBe(true);
    expect(result.weekRespOk).toBe(true);
  });

  it("PER-SITE GUARD: name reaches the CLUSTER USER block (cluster site)", () => {
    // Reverting the cluster site to userContext:undefined fails ONLY this.
    const cluster = callsForGrain(result, "cluster");
    expect(cluster.length).toBeGreaterThanOrEqual(1);
    expect(cluster.every((c) => c.userHasName)).toBe(true);
  });

  it("PER-SITE GUARD: name reaches the DAY USER block (day site)", () => {
    // Reverting the day site to userContext:undefined fails ONLY this.
    const day = callsForGrain(result, "day");
    expect(day.length).toBeGreaterThanOrEqual(1);
    expect(day.every((c) => c.userHasName)).toBe(true);
  });

  it("PER-SITE GUARD: name reaches the WEEK USER block (week site)", () => {
    // Reverting the week site to userContext:undefined fails ONLY this.
    const week = callsForGrain(result, "week");
    expect(week.length).toBeGreaterThanOrEqual(1);
    expect(week.every((c) => c.userHasName)).toBe(true);
  });

  it("name reaches EVERY container prompt that fired (no leak at any grain)", () => {
    const containers = result.calls.filter((c) => c.grain !== "atom" && c.grain !== "unknown");
    expect(containers.length).toBeGreaterThanOrEqual(3);
    expect(containers.every((c) => c.userHasName)).toBe(true);
  });
});
