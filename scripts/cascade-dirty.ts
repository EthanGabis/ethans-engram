#!/usr/bin/env bun
// One-shot: re-narrate every lego currently marked state='dirty'.
//
// Thin CLI wrapper over runCascade() from src/replay/service.ts. No adapter
// polling, no catchup, no event ingestion — just dirty cascade.
//
// Usage: bun run scripts/cascade-dirty.ts
// (Model resolves via src/narrate/model.ts ATOM_DEFAULT_MODEL — defaults to
// see src/narrate/default-model.ts; override with ENGRAM_ATOM_MODEL env.)

import { openDb, defaultDbPath } from "../src/db";
import { loadDotEnv } from "../src/dotenv";
import {
  runCascade,
  type NarrateFn,
  type NarrateRequest,
  type NarrateResponse,
} from "../src/replay/service";
import { buildNarrateSystemPrompt, buildNarrateUserPrompt } from "../src/narrate/prompt";
import { callOllama } from "../src/narrate/ollama";

loadDotEnv();

const db = openDb(defaultDbPath());

const narrate: NarrateFn = async (req: NarrateRequest): Promise<NarrateResponse> => {
  const system = buildNarrateSystemPrompt();
  const user = buildNarrateUserPrompt({
    grain: req.grain,
    coord: req.coord,
    timeline: req.timeline,
    priorContext: req.priorText || undefined,
    userContext: req.userContext,
  });
  const t0 = Date.now();
  const r = await callOllama(system, user);
  return { ...r, elapsedMs: Date.now() - t0 };
};

const startTs = Date.now();
const result = await runCascade(db, narrate, {
  maxSessionRollups: 1_000,
  maxDayNarrations: 500,
  maxWeekNarrations: 100,
  log: (s) => console.log(s),
  onLegoProgress: (info) => {
    const secs = (info.elapsedMs / 1000).toFixed(1);
    console.log(
      `  [${info.grain} ${info.index}/${info.total}] ${info.coord} (${secs}s)`,
    );
  },
});

console.log(
  JSON.stringify({
    event: "done",
    iter: result.iterations,
    narrated: {
      session: result.sessions_narrated,
      day: result.days_narrated,
      week: result.weeks_narrated,
    },
    dirty_remaining: result.dirty_backlog_remaining,
    elapsed_s: ((Date.now() - startTs) / 1000).toFixed(0),
  }),
);

db.close();
