// Verb registry — single source of truth mapping verb names to the
// engram handler that backs them. The server harness (cli/commands/serve.ts) walks
// this array and registers each entry as an HTTP route.
//
// One entry per CLI verb. Names are snake_case with `engram_` prefix so
// they stay unique when an agent framework lists them as tools.
// Reads carry readOnlyHint + idempotentHint, so a client can retry them
// safely; writes omit those.
//
// Each handler receives a ServerContext (db + sessionId) plus the parsed
// args. The handler returns a HandlerResult — the serve.ts wrapper
// converts it to a JSON envelope.

import { z } from "zod";
import type { Database } from "bun:sqlite";

import {
  handleVersion, handleStats, handleConfig, handleDirty, handleSubjects,
  handleList, handleSearch, handleSubject, handleCoverage, handleStatus,
  handleSnapshot, handleRaw, handleSkill,
  handlePrevNext, handleCoordRead, handleEventDrilldown, handleRange,
  handleWindow, handleLifeline, handleConvergence,
  handleNote,
  HandlerError,
  type HandlerResult,
} from "./handlers";
import { setCursor, getCursor } from "./state";

export interface ServerContext {
  db: Database;
  sessionId: string; // m_<uuid> minted at server startup
}

export interface VerbEntry {
  name: string;
  description: string;
  // Zod schema for the tool's input. serve.ts validates every request against it.
  inputSchema: z.ZodObject<z.ZodRawShape>;
  annotations: {
    readOnlyHint?: boolean;
    idempotentHint?: boolean;
  };
  handler: (ctx: ServerContext, args: Record<string, unknown>) => HandlerResult;
}

const ReadAnno = { readOnlyHint: true, idempotentHint: true };
const WriteAnno = { readOnlyHint: false, idempotentHint: false };
const timeGrainSchema = z.enum(["session", "day", "week"]);

// =====================
// Read tools
// =====================

const versionVerb: VerbEntry = {
  name: "engram_version",
  description: "Return the engram CLI version. Zero side effects.",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: () => handleVersion(),
};

const statsVerb: VerbEntry = {
  name: "engram_stats",
  description: "Row counts across raw_events, lego grain tables, etc. Cheap.",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: (ctx) => handleStats(ctx.db),
};

const configVerb: VerbEntry = {
  name: "engram_config",
  description: "Effective engram config (env + ~/.engram/config.json).",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: () => handleConfig(),
};

const dirtyVerb: VerbEntry = {
  name: "engram_dirty",
  description: "List legos awaiting (re-)narration. Daemon picks these up next poll.",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: (ctx) => handleDirty(ctx.db),
};

const subjectsVerb: VerbEntry = {
  name: "engram_subjects",
  description: "Top subjects (people/projects) by event count. Optional kind / search filters.",
  inputSchema: z.object({
    limit: z.number().int().min(1).max(200).optional().describe("Max rows. Default 30."),
    kind: z.string().optional().describe("Filter by subject kind (e.g. 'project', 'person')."),
    search: z.string().optional().describe("Substring match on subject id."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleSubjects(ctx.db, args),
};

const listVerb: VerbEntry = {
  name: "engram_list",
  description: "Browse recent legos for one grain. Default grain=day, limit=20.",
  inputSchema: z.object({
    grain: z.enum(["session", "day", "week"]).optional()
      .describe("Lego grain. Default 'day'."),
    limit: z.number().int().min(1).max(200).optional()
      .describe("Max rows. Default 20."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleList(ctx.db, args as { grain?: "session" | "day" | "week"; limit?: number }),
};

const searchVerb: VerbEntry = {
  name: "engram_search",
  description: "FTS5 search. Default scope='both' returns {legos, raw}.",
  inputSchema: z.object({
    query: z.string().describe("FTS5 query. Quote phrases; avoid AND/OR/NEAR/parentheses."),
    scope: z.enum(["legos", "raw", "both"]).optional()
      .describe("Search target. Default 'both'."),
    limit: z.number().int().min(1).max(200).optional()
      .describe("Max hits per scope. Default 20."),
    grain: z.string().optional().describe("Filter legos by grain (only when scope includes 'legos')."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleSearch(ctx.db, args as { query: string; scope?: "legos" | "raw" | "both"; limit?: number; grain?: string }),
};

const subjectVerb: VerbEntry = {
  name: "engram_subject",
  description: "Legos touching one subject, most-recent first. Accepts 'kind:id' or bare id with --kind.",
  inputSchema: z.object({
    subjectId: z.string().describe("Subject id (e.g. 'TrueTTS') or 'kind:id' form."),
    kind: z.string().optional(),
    grain: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleSubject(ctx.db, args as { subjectId: string; kind?: string; grain?: string; limit?: number }),
};

const coverageVerb: VerbEntry = {
  name: "engram_coverage",
  description: "Per-source min/max/count summary, or day×source matrix when --range is set.",
  inputSchema: z.object({
    range: z.string().optional()
      .describe("Optional 'D-A..D-B' range for the per-day matrix view."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleCoverage(ctx.db, args as { range?: string }),
};

const statusVerb: VerbEntry = {
  name: "engram_status",
  description: "Daemon liveness probe + per-source watermarks + dirty count.",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: (ctx) => handleStatus(ctx.db),
};

const snapshotVerb: VerbEntry = {
  name: "engram_snapshot",
  description: "Pre-compressed briefing of recent activity (text by default; --json for structured).",
  inputSchema: z.object({
    mode: z.enum(["text", "json"]).optional()
      .describe("Output mode. Default 'text'."),
    maxTokens: z.number().int().min(100).max(20000).optional()
      .describe("Token budget for the briefing. Default 2000."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    // hook-json mode is CLI-only (Claude Code SessionStart hook). HTTP path
    // ignores hookEventName and only supports text/json.
    const a = args as { mode?: "text" | "json"; maxTokens?: number };
    const mode = a.mode ?? "text";
    const snapArgs: { mode: "text" | "json"; maxTokens?: number } = { mode };
    if (a.maxTokens !== undefined) snapArgs.maxTokens = a.maxTokens;
    return handleSnapshot(ctx.db, snapArgs);
  },
};

const rawVerb: VerbEntry = {
  name: "engram_raw",
  description: "Raw event feed. Filter by source/type/subject/since/until.",
  inputSchema: z.object({
    limit: z.number().int().min(1).max(10000).optional(),
    source: z.string().optional()
      .describe("Source filter ('claude', 'git', 'gmail', 'calendar', 'agent')."),
    type: z.string().optional()
      .describe("Type filter. Explicit type bypasses the infrastructure-event filter."),
    subject: z.string().optional().describe("Filter to events touching one subject id."),
    since: z.number().int().optional().describe("Unix-ts lower bound."),
    until: z.number().int().optional().describe("Unix-ts upper bound."),
    asc: z.boolean().optional().describe("Ascending order. Default descending."),
    compact: z.boolean().optional().describe("Compact one-line-per-event shape."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleRaw(ctx.db, args as Record<string, unknown>),
};

const skillVerb: VerbEntry = {
  name: "engram_skill",
  description: "Return the agent protocol (SKILL.md content) — how to use engram correctly.",
  inputSchema: z.object({}),
  annotations: ReadAnno,
  handler: (ctx) => handleSkill(ctx.db),
};

const prevVerb: VerbEntry = {
  name: "engram_prev",
  description: "Previous sibling of the current cursor (or --from anchor).",
  inputSchema: z.object({
    fromCoord: z.string().optional().describe("Explicit anchor coord. Defaults to cursor or latest week."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { fromCoord?: string };
    const fromCoord = a.fromCoord ?? getCursor();
    const pnArgs: { direction: "prev"; fromCoord?: string } = { direction: "prev" };
    if (fromCoord) pnArgs.fromCoord = fromCoord;
    const r = handlePrevNext(ctx.db, pnArgs);
    setCursor(r._legoData.lego.coord);
    return r;
  },
};

const nextVerb: VerbEntry = {
  name: "engram_next",
  description: "Next sibling of the current cursor (or --from anchor).",
  inputSchema: z.object({
    fromCoord: z.string().optional().describe("Explicit anchor coord. Defaults to cursor or latest week."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { fromCoord?: string };
    const fromCoord = a.fromCoord ?? getCursor();
    const pnArgs: { direction: "next"; fromCoord?: string } = { direction: "next" };
    if (fromCoord) pnArgs.fromCoord = fromCoord;
    const r = handlePrevNext(ctx.db, pnArgs);
    setCursor(r._legoData.lego.coord);
    return r;
  },
};

const periodVerb: VerbEntry = {
  name: "engram_period",
  description: "Read a named time period: 'today', 'yesterday', 'this-week', 'last-week', or 'Nd' / 'Nw' (e.g. '3d' for 3 days ago, '2w' for 2 weeks ago).",
  inputSchema: z.object({
    when: z.string().describe("Period token: today | yesterday | this-week | last-week | <N>d | <N>w"),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { when: string };
    const r = handleCoordRead(ctx.db, { token: a.when });
    setCursor(r._result.legoData.lego.coord);
    return r;
  },
};

const legoVerb: VerbEntry = {
  name: "engram_lego",
  description: "Read a specific lego by coord (W-YYYY-MM-DD, D-YYYY-MM-DD, S-<ts>) or grain alias (week, day, session → latest).",
  inputSchema: z.object({
    coord: z.string().describe("Coord token or grain alias."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { coord: string };
    const r = handleCoordRead(ctx.db, { token: a.coord });
    setCursor(r._result.legoData.lego.coord);
    return r;
  },
};

const eventVerb: VerbEntry = {
  name: "engram_event",
  description: "Drill into one event by short id (e85) or natural id.",
  inputSchema: z.object({
    id: z.string().describe("Event id — e<base36> short form or full natural_id."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { id: string };
    const r = handleEventDrilldown(ctx.db, a.id);
    if (!r) throw new HandlerError("BAD_ID", `no event with id: ${a.id}`);
    return r;
  },
};

const rangeVerb: VerbEntry = {
  name: "engram_range",
  description: "Events in a time range with overlapping day-rollup prose. Tokens are coords or unix ts.",
  inputSchema: z.object({
    start: z.string().describe("Start token (e.g. 'D-2026-04-13' or unix ts)."),
    end: z.string().describe("End token (e.g. 'D-2026-04-19' or unix ts)."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => {
    const a = args as { start: string; end: string };
    return handleRange(ctx.db, { startToken: a.start, endToken: a.end });
  },
};

const windowVerb: VerbEntry = {
  name: "engram_window",
  description: "UI time-window scan: overlapping legos plus optional subjects and notes.",
  inputSchema: z.object({
    start: z.coerce.string().describe("Start coord token or unix ts."),
    end: z.coerce.string().describe("End coord token or unix ts."),
    grains: z.array(timeGrainSchema).optional().describe("Optional grain filter."),
    withSubjects: z.boolean().optional().describe("Include subject ids per lego. Default true."),
    withNotes: z.boolean().optional().describe("Include notes in the window. Default true."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleWindow(ctx.db, args as {
    start: string;
    end: string;
    grains?: Array<"session" | "day" | "week">;
    withSubjects?: boolean;
    withNotes?: boolean;
  }),
};

const lifelineVerb: VerbEntry = {
  name: "engram_lifeline",
  description: "UI subject lifeline: legos a subject appears in within a window.",
  inputSchema: z.object({
    subjectId: z.string().describe("Subject id."),
    start: z.coerce.string().optional().describe("Start coord token or unix ts. Default -90 days."),
    end: z.coerce.string().optional().describe("End coord token or unix ts. Default now."),
    grains: z.array(timeGrainSchema).optional().describe("Optional grain filter. Default day/session."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleLifeline(ctx.db, args as {
    subjectId: string;
    start?: string;
    end?: string;
    grains?: Array<"session" | "day" | "week">;
  }),
};

const convergenceVerb: VerbEntry = {
  name: "engram_convergence",
  description: "UI co-presence graph: subject pairs sharing legos in a window.",
  inputSchema: z.object({
    start: z.coerce.string().describe("Start coord token or unix ts."),
    end: z.coerce.string().describe("End coord token or unix ts."),
    topN: z.number().int().min(1).max(50).optional().describe("Max pairs. Default 20."),
  }),
  annotations: ReadAnno,
  handler: (ctx, args) => handleConvergence(ctx.db, args as {
    start: string;
    end: string;
    topN?: number;
  }),
};

// =====================
// Write tools
// =====================

function makeNoteVerb(noteType: string, description: string): VerbEntry {
  return {
    name: `engram_${noteType}`,
    description,
    inputSchema: z.object({
      text: z.string().describe(`The ${noteType} text.`),
      refs: z.array(z.string()).optional()
        .describe("Explicit refs (event ids). When omitted, refs are auto-captured from your most recent lego read."),
    }),
    annotations: WriteAnno,
    handler: (ctx, args) => {
      const a = args as { text: string; refs?: string[] };
      const refs = a.refs ?? [];
      const noteArgs: { type: string; text: string; refs?: string[]; autoRef: boolean } = {
        type: noteType,
        text: a.text,
        autoRef: refs.length === 0,
      };
      if (refs.length > 0) noteArgs.refs = refs;
      return handleNote(ctx.db, ctx.sessionId, noteArgs);
    },
  };
}

const decisionVerb = makeNoteVerb("decision", "Record a decision. A choice was made and the reasoning matters.");
const observationVerb = makeNoteVerb("observation", "Record an observation. A pattern you noticed worth surfacing for future agents.");
const aliasVerb = makeNoteVerb("alias", "Record an alias. Same person/project referenced two ways across sources.");
const correctionVerb = makeNoteVerb("correction", "Record a correction. A prior memory was wrong; pass --refs to cite it.");
const projectVerb = makeNoteVerb("project", "Record project context. What the user is building, beyond commit messages.");
const relationshipVerb = makeNoteVerb("relationship", "Record a relationship. How people relate, for future-read disambiguation.");
const reportVerb = makeNoteVerb("report", "Record a session summary. Use as the final write at session end.");

const noteVerb: VerbEntry = {
  name: "engram_note",
  description: "Legacy --type note write. Prefer the type-specific verbs (engram_decision, engram_observation, etc).",
  inputSchema: z.object({
    type: z.enum(["decision", "observation", "alias", "correction", "project", "relationship", "report"])
      .describe("Note type."),
    text: z.string().describe("The note text."),
    refs: z.array(z.string()).optional().describe("Explicit refs. No auto-capture in this verb."),
  }),
  annotations: WriteAnno,
  handler: (ctx, args) => {
    const a = args as { type: string; text: string; refs?: string[] };
    const refs = a.refs ?? [];
    const noteArgs: { type: string; text: string; refs?: string[]; autoRef: boolean } = {
      type: a.type,
      text: a.text,
      autoRef: false,
    };
    if (refs.length > 0) noteArgs.refs = refs;
    return handleNote(ctx.db, ctx.sessionId, noteArgs);
  },
};

// =====================
// Registry
// =====================

export const VERB_REGISTRY: ReadonlyArray<VerbEntry> = [
  // Read
  versionVerb, statsVerb, configVerb, dirtyVerb, subjectsVerb,
  listVerb, searchVerb, subjectVerb, coverageVerb, statusVerb,
  snapshotVerb, rawVerb, skillVerb,
  prevVerb, nextVerb, periodVerb, legoVerb, eventVerb, rangeVerb,
  windowVerb, lifelineVerb, convergenceVerb,
  // Write
  decisionVerb, observationVerb, aliasVerb, correctionVerb,
  projectVerb, relationshipVerb, reportVerb, noteVerb,
];
