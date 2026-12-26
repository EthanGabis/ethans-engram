// src/heatfind/map.ts — `engram map "<topic>"`: the year at a glance for ONE topic.
//
// find answers "where is the needle"; map answers "what is the story" — the whole span
// with the topic's heat painted onto the EXISTING tree: a month strip for shape, the hot
// WEEKS in time order carrying their already-narrated headlines (the narrative skeleton
// was written at bake time — this view just selects it), each with its hottest day and
// atom, quiet stretches collapsed, and the LATEST tail so the thread's terminus is always
// on the map. Scoring is computeHeat — the same engine as find, projected onto time.
//
// Deterministic by design: the serve is evidence; the reader writes the story.

import type { Database } from "bun:sqlite";
import { computeHeat, heatSnippet, latestBlock, countLine, registerLine, type HeatComputation } from "./query.ts";
import { combineMinP } from "./tree.ts";
import { select } from "./select.ts";
import { weekCoord, weekCoordToTsRange } from "../grouper/week.ts";
import { legoToDateCoord, legoCoordToDate, lookup } from "../render/tree-coord.ts";
import { headlineOf, buildFocusTree, buildMonthRoots, frontierFill, renderFrontier, type FrontierNode } from "../render/tree-view.ts";
import { redact } from "../render/redact.ts";

// Week density is BUDGET-DRIVEN (2026-08-08, replacing a fixed 8-week display cap that
// anchored an 8-item checklist on a 645-mention relationship): hottest weeks are added
// while the rendered map fits the budget; display stays chronological. Default keeps the
// map compact; heavy topics earn depth with the same zoom dial as every read:
//   map "Lukas Weber" 12k
const DEFAULT_MAP_BUDGET = 2500;
const MAP_WEEKS_GUARD = 40; // pathology bound only — budget is the real limiter
const SNIP_CAP = 160;       // per-line snippet cap — map lines stay lines
const GLYPHS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const glyphOf = (p: number): string => {
  const nlp = Math.max(0, -Math.log10(Math.max(p, 1e-12)));
  return GLYPHS[Math.min(GLYPHS.length - 1, Math.floor((nlp / 4) * GLYPHS.length))]!;
};
const heatNum = (p: number) => (-Math.log10(Math.max(p, 1e-12))).toFixed(1);
const trimTo = (s: string, cap: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > cap ? flat.slice(0, cap).trimEnd() + "…" : flat;
};

export type MapOpts = {
  embed?: Parameters<typeof computeHeat>[2] extends infer O ? (O extends { embed?: infer E } ? E : never) : never;
  displayCoord?: (coord: string) => string;
  redactFn?: (text: string) => string;
  budget?: number; // zoom dial: how much map fits (weeks added hottest-first while it fits)
};

export async function renderMap(db: Database, query: string, opts: MapOpts = {}): Promise<string> {
  const budget = opts.budget ?? DEFAULT_MAP_BUDGET;
  const disp = opts.displayCoord ?? ((c: string) => legoToDateCoord(db, c) ?? c);
  const red = opts.redactFn ?? ((t: string) => redact(t));
  const h: HeatComputation = await computeHeat(db, query, { embed: opts.embed as any });

  const { combined } = combineMinP(h.nodes, h.pById, weekCoord);

  // Every week that holds any scored node, keyed by the grouper week coord ("W-YYYY-MM-DD").
  // Week LEGOS share that coord shape, so their own heat participates via combineMinP.
  const weekKeys = [...new Set(h.nodes.map((n) => weekCoord(n.start_ts)))];
  const scoredWeeks = weekKeys.map((w) => ({ item: w, p: combined.get(w) ?? 1 }));
  const sel = select(scoredWeeks);

  const exactWeeks = new Set<string>();
  const atomByCoord = new Map(h.atoms.map((a) => [a.coord, a]));
  for (const c of h.exact) { const a = atomByCoord.get(c); if (a) exactWeeks.add(weekCoord(a.start_ts)); }

  const out: string[] = [
    `map of "${query}" — the span at a glance  (█ = hot · week rows carry the memory's own headline · ★ = exact text match · read any address to go deeper):`,
  ];
  const cl0 = countLine(h);
  if (cl0) out.push(cl0);
  const rl0 = registerLine(h, disp);
  if (rl0) out.push(rl0);

  if (sel.abstain && h.exact.size === 0 && h.floor.size === 0) {
    out.push(`  ⚠ nothing lights up for "${query}" — but a cold map is NOT proof of absence; the memory may phrase it differently. Try find "${query}", or read the period the question names directly (a month \`3.2024\`, a week \`W.7.3.2024\`, a day \`7.3.2024 30k\`).`);
    return red(out.join("\n"));
  }

  // Shown weeks: hottest-first while the estimated render fits the budget (each week block
  // ≈ its line + up to 2 sub-lines), plus every exact-hit week; TIME order for display —
  // the story reads forward. Budget is the limiter; the guard only stops pathology.
  const WEEK_BLOCK_TOK = 170; // header+day+atom lines — calibrated to measured real blocks (8-week era ≈ 1.6k total)
  const fixedTok = 320;      // header + strip + LATEST + footer + zoom-hint overheads
  const shown = new Set<string>();
  let mapTok = fixedTok;
  if (!sel.abstain) for (const s of sel.ranked) {
    if (shown.size >= MAP_WEEKS_GUARD || mapTok + WEEK_BLOCK_TOK > budget) break;
    shown.add(s.item); mapTok += WEEK_BLOCK_TOK;
  }
  // Exact-hit weeks append WITHIN the budget (mirroring find's guaranteed-rows law:
  // append-within-cap, never unbounded) — a person's NAME exact-matches every week
  // they appear, and unbounded appends made the budget decorative on name topics.
  for (const w of exactWeeks) {
    if (shown.size >= MAP_WEEKS_GUARD || mapTok + WEEK_BLOCK_TOK > budget) break;
    if (!shown.has(w)) { shown.add(w); mapTok += WEEK_BLOCK_TOK; }
  }
  const weeksChrono = [...shown].sort();
  // The map teaches its own zoom (⚑-hint doctrine: the instruction arrives in-context, as a
  // ready-to-run example, at the moment it's needed): the hottest shown weeks carry a zoom line.
  const zoomWorthy = new Set([...shown].sort((a, b) => (combined.get(a) ?? 1) - (combined.get(b) ?? 1)).slice(0, 3));

  // Month strip across the corpus span of scored nodes — the topic's silhouette.
  out.push("", monthStripOf(h), "");

  // Group nodes per week once for the sub-lines.
  const byWeek = new Map<string, typeof h.nodes>();
  for (const n of h.nodes) {
    const w = weekCoord(n.start_ts);
    (byWeek.get(w) ?? byWeek.set(w, []).get(w)!).push(n);
  }

  let prevEnd: number | null = null;
  let quietRun = 0;
  for (const w of weeksChrono) {
    const range = weekCoordToTsRange(w);
    if (range && prevEnd != null && range.start > prevEnd) {
      const gapWeeks = Math.round((range.start - prevEnd) / (7 * 86400));
      if (gapWeeks >= 1) out.push(`   (… ${gapWeeks} quiet week${gapWeeks > 1 ? "s" : ""} …)`);
      quietRun += gapWeeks;
    }
    prevEnd = range?.end ?? prevEnd;

    const date = (legoCoordToDate(w) ?? w).replace(/^W\./, "");
    const wp = combined.get(w) ?? 1;
    const members = byWeek.get(w) ?? [];
    const weekSummary = h.summaryByCoord.get(w) ?? "";
    // Headline: the week's own narration; else its hottest day's — the skeleton always speaks.
    let headline = headlineOf(weekSummary);
    const days = members.filter((n) => n.grain === "day").sort((a, b) => (combined.get(a.coord) ?? 1) - (combined.get(b.coord) ?? 1));
    if (!headline && days[0]) headline = headlineOf(h.summaryByCoord.get(days[0].coord) ?? "");
    out.push(`W.${date}  ${glyphOf(wp)} ${heatNum(wp).padStart(4)}  ${trimTo(headline, 110)}`);

    const hotDay = days[0];
    if (hotDay) {
      const dh = headlineOf(h.summaryByCoord.get(hotDay.coord) ?? "");
      if (dh && dh !== headline) out.push(`    ${(disp(hotDay.coord) ?? "").padEnd(14)} ${trimTo(dh, 100)}`);
    }
    const atoms = members.filter((n) => n.grain === "atom").sort((a, b) => (h.pById.get(a.coord) ?? 1) - (h.pById.get(b.coord) ?? 1));
    const hotAtom = atoms.find((a) => h.exact.has(a.coord)) ?? atoms[0];
    if (hotAtom) {
      const mark = h.exact.has(hotAtom.coord) ? "★" : h.floor.has(hotAtom.coord) ? "☆" : "·";
      const snip = heatSnippet(h, hotAtom.coord) || h.summaryByCoord.get(hotAtom.coord) || "";
      if (snip) out.push(`    ${mark} ${(disp(hotAtom.coord) ?? "").padEnd(14)} ${trimTo(snip, SNIP_CAP)}`);
    }
    if (zoomWorthy.has(w)) out.push(`    ↳ zoom: map "${query}" W.${date} — that week day-by-day, hottest records inline`);
  }

  // LATEST — the thread's terminus is part of the story, always on the map.
  // Eligibility is TOPIC-HOT atoms only (ranked by own heat) + the lexical channels —
  // never "every atom in a shown week": a hot week's dinner chatter is not the topic's
  // last word (first self-test served kheer small talk as the terminus; this is the fix).
  const LATEST_POOL = 25;
  const hotAtoms = new Set(
    h.nodes.filter((n) => n.grain === "atom")
      .sort((a, b) => (h.pById.get(a.coord) ?? 1) - (h.pById.get(b.coord) ?? 1))
      .slice(0, LATEST_POOL).map((n) => n.coord),
  );
  out.push(...latestBlock(h, hotAtoms, disp));

  if (quietRun > 0 || weeksChrono.length < weekKeys.length) {
    out.push("", `(${weeksChrono.length} of ${weekKeys.length} weeks shown — the hot ones; quiet weeks hold no strong match for this topic)`);
  }
  return red(out.join("\n"));
}

// ── the month strip (shared): the topic's silhouette across the whole corpus span ──
// The windowed map keeps the WHOLE strip and brackets the window's months, so an agent
// zoomed into August still sees October lighting up — the story outside the window stays
// on the map even when the rows don't.
function monthStripOf(h: HeatComputation, mark?: { start: number; end: number }): string {
  let minTs = Infinity, maxTs = -Infinity;
  for (const n of h.nodes) { if (n.start_ts < minTs) minTs = n.start_ts; if (n.start_ts > maxTs) maxTs = n.start_ts; }
  if (h.cut != null && h.cut - 1 < maxTs) maxTs = h.cut - 1;
  if (!isFinite(minTs) || !isFinite(maxTs)) return "";
  const monthP = new Map<string, number>();
  for (const n of h.nodes) {
    const d = new Date(n.start_ts * 1000);
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    const p = h.pById.get(n.coord) ?? 1;
    if (p < (monthP.get(key) ?? 1)) monthP.set(key, p);
  }
  const strip: string[] = [];
  const dStart = new Date(minTs * 1000), dEnd = new Date(maxTs * 1000);
  let y = dStart.getUTCFullYear(), m = dStart.getUTCMonth();
  let curYear = -1;
  while (y < dEnd.getUTCFullYear() || (y === dEnd.getUTCFullYear() && m <= dEnd.getUTCMonth())) {
    if (y !== curYear) { strip.push(`${y} `); curYear = y; }
    const mStart = Math.floor(Date.UTC(y, m, 1) / 1000);
    const mEnd = Math.floor(Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, 1) / 1000);
    const cell = `${MONTHS[m]} ${glyphOf(monthP.get(`${y}-${m}`) ?? 1)}`;
    strip.push(mark && mStart < mark.end && mEnd > mark.start ? `[${cell}]  ` : `${cell}  `);
    m++; if (m === 12) { m = 0; y++; }
  }
  return strip.join("").trimEnd();
}

// ── the windowed map: `map "<topic>" 8.2024` — the regular viewer, heat-steered ──
// Ethan's shape (2026-08-08, replacing a bespoke day-rows draft): the windowed map IS the
// tree view the agent already reads — same skeleton, same addresses, same ▣ record tier —
// with the topic's heat doing two jobs: (1) steering the frontier budget (hot subtrees
// expand first, hot atoms inline their records first) and (2) painting glyphs on the rows.
// One mechanism, new meaning. Non-negotiable extra: THE STORY CONTINUES tail — a past
// window without the thread's after-window terminus is the false-"still open" machine.

export type MapWindowSpec = { kind: "month" | "week" | "day"; label: string; start: number; end: number; year: number; month?: number; addr: string };

/** Parse a window address (month `8.2024` · week `W.18.8.2024` · day `18.8.2024`).
 *  Deeper coords are NOT windows — a sub-day address deserves the day read itself. */
export function parseMapWindow(addr: string): MapWindowSpec | null {
  let m = addr.match(/^(\d{1,2})\.(\d{4})$/);
  if (m) {
    const month = +m[1]!, year = +m[2]!;
    if (month < 1 || month > 12) return null;
    const start = Math.floor(Date.UTC(year, month - 1, 1) / 1000);
    const end = Math.floor(Date.UTC(month === 12 ? year + 1 : year, month % 12, 1) / 1000);
    return { kind: "month", label: addr, start, end, year, month, addr };
  }
  m = addr.match(/^W\.(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (m) {
    const d = +m[1]!, mo = +m[2]!, y = +m[3]!;
    const range = weekCoordToTsRange(weekCoord(Math.floor(Date.UTC(y, mo - 1, d, 12) / 1000)));
    if (!range) return null;
    return { kind: "week", label: addr, start: range.start, end: range.end, year: y, addr };
  }
  m = addr.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (m) {
    const d = +m[1]!, mo = +m[2]!, y = +m[3]!;
    const start = Math.floor(Date.UTC(y, mo - 1, d) / 1000);
    return { kind: "day", label: addr, start, end: start + 86400, year: y, addr };
  }
  return null;
}

// A zoomed map is a READ (records inline are its point) — it defaults like one, not like
// the compact year map.
const DEFAULT_MAP_WINDOW_BUDGET = 8000;

export async function renderMapWindow(db: Database, query: string, win: MapWindowSpec, opts: MapOpts = {}): Promise<string> {
  const budget = opts.budget ?? DEFAULT_MAP_WINDOW_BUDGET;
  const disp = opts.displayCoord ?? ((c: string) => legoToDateCoord(db, c) ?? c);
  const red = opts.redactFn ?? ((t: string) => redact(t));
  // FULL-corpus heat (no window filter): the strip and the story-continues tail need the
  // records OUTSIDE the window; the rows below filter themselves by structure.
  const h: HeatComputation = await computeHeat(db, query, { embed: opts.embed as any });
  const atomBy = new Map(h.atoms.map((a) => [a.coord, a]));

  const out: string[] = [
    `map of "${query}" in ${win.label} — the window, heat-steered  (█ = hot for this topic · ★ = exact text match · ▣ = the record itself, inlined under hot rows · addresses drill deeper):`,
  ];
  const clw = countLine(h);
  if (clw) out.push(clw);
  const rlw = registerLine(h, disp);
  if (rlw) out.push(rlw);
  const strip = monthStripOf(h, win);
  if (strip) out.push("", strip, "");

  // Window skeleton = the SAME roots the regular reads use.
  let roots: FrontierNode[] | null = null;
  if (win.kind === "month") roots = buildMonthRoots(db, win.year, win.month!);
  else {
    const r = lookup(db, win.addr);
    if (r) roots = buildFocusTree(db, win.addr, r.node.grain, r.children);
  }
  if (!roots || roots.length === 0) {
    out.push(`  ⚠ nothing narrated in ${win.label} — the strip above shows where "${query}" actually lives; zoom a lit month, or find "${query}".`);
    return red(out.join("\n"));
  }

  // Effective heat: a container is as hot as its hottest descendant (min-p down the subtree).
  // The LEXICAL channels floor an atom's p — a name query embeds weakly (vector-cold) while
  // exact-matching everywhere, and without this floor the whole window rendered ▁ with the
  // budget steering nowhere (first self-test probe). Same lean-warm fusion as find's ★/☆ rows.
  const EXACT_P = 0.03, FLOOR_P = 0.1;
  const atomP = (c: string): number => {
    let p = h.pById.get(c) ?? 1;
    if (h.exact.has(c)) p = Math.min(p, EXACT_P);
    else if (h.floor.has(c)) p = Math.min(p, FLOOR_P);
    return p;
  };
  const effP = new Map<string, number>();
  const walkP = (n: FrontierNode): number => {
    let p = n.grain === "atom" ? atomP(n.coord) : (h.pById.get(n.coord) ?? 1);
    for (const c of n.children) p = Math.min(p, walkP(c));
    effP.set(n.coord, p);
    return p;
  };
  roots.forEach(walkP);

  // Honesty banner when the topic barely lights inside the window: the rows still render
  // (the window's own story), but the reader is told the heat is faint on purpose.
  const inWinAtom = (c: string) => { const a = atomBy.get(c); return !!a && a.start_ts >= win.start && a.start_ts < win.end; };
  const winNodes = h.nodes.filter((n) => n.start_ts >= win.start && n.start_ts < win.end);
  const selWin = select(winNodes.map((n) => ({ item: n, p: h.pById.get(n.coord) ?? 1 })));
  const coldWin = selWin.abstain && ![...h.exact].some(inWinAtom) && ![...h.floor].some(inWinAtom);
  if (coldWin) {
    out.push(`  ⚠ "${query}" barely lights up inside ${win.label} — rows below are the window's own story. The strip shows where the topic burns; a cold window is NOT proof of absence.`);
  }

  // Heat-steered frontier: hot subtrees expand first; hot atoms inline their ▣ records first.
  // A third of the budget is WALLED OFF for the record tier — a month is far bigger than any
  // sane budget, and headline expansion would otherwise consume everything, serving zero ▣
  // (the windowed map's whole point). Reserve = records guaranteed at any budget.
  const reserve = Math.min(3000, Math.floor(budget / 3));
  const fill = frontierFill(roots, budget, (a, b) =>
    (effP.get(a.coord)! - effP.get(b.coord)!) || (a.depth - b.depth) || (b.end_ts - a.end_ts), reserve);
  renderFrontier(roots, fill, out, (n) => ({
    pre: `${glyphOf(effP.get(n.coord) ?? 1)} `,
    mark: n.grain === "atom" ? (h.exact.has(n.coord) ? "★" : h.floor.has(n.coord) ? "☆" : undefined) : undefined,
  }));

  // ⚑ HOTTEST DAY — the zoom NAVIGATES; the day's full ▣ records TESTIFY. Acid11 Reyes
  // died exactly here: the lane zoomed the right month and never read its hottest day
  // whole — the gate line sat deep in an attachment no serve inlined. The ⚑ pattern is
  // the one teaching channel measured to be followed; name the day + the ready command.
  if (win.kind !== "day" && !coldWin) {
    let hotDay: FrontierNode | undefined = undefined;
    let hotP = 2, hotTs = 0;
    const scan = (n: FrontierNode) => {
      if (n.grain === "day") {
        const p = effP.get(n.coord) ?? 1;
        // ties (two ★-floored days) break toward the NEWER day — recency is the better bet
        if (p < hotP || (p === hotP && n.start_ts > hotTs)) { hotP = p; hotTs = n.start_ts; hotDay = n; }
      }
      n.children.forEach(scan);
    };
    roots.forEach(scan);
    if (hotDay !== undefined && hotP < 1) {
      const addr = (hotDay as FrontierNode).addr;
      out.push("", `⚑ hottest day in this window: ${addr} — read it whole before you conclude anything about it: ${addr} 30k (the zoom navigates; the day's full ▣ records testify)`);
    }
  }

  // THE STORY CONTINUES — the after-window terminus. Topic-hot pool only (+ lexical),
  // date-descending: the newest later record is the thread's real status.
  const laterHot = h.nodes
    .filter((n) => n.grain === "atom" && n.start_ts >= win.end)
    .sort((a, b) => (h.pById.get(a.coord) ?? 1) - (h.pById.get(b.coord) ?? 1))
    .slice(0, 25).map((n) => n.coord);
  const laterLex = [...h.exact, ...h.floor].filter((c) => { const a = atomBy.get(c); return !!a && a.start_ts >= win.end; });
  const contRows = [...new Set([...laterHot, ...laterLex])]
    .map((c) => atomBy.get(c))
    .filter((a): a is NonNullable<typeof a> => !!a)
    .sort((a, b) => b.start_ts - a.start_ts)
    .slice(0, 3);
  if (contRows.length > 0) {
    out.push("", `THE STORY CONTINUES — the last word on "${query}" AFTER ${win.label} (never ship a status from inside a window without this):`);
    contRows.forEach((a, i) => {
      const snip = (heatSnippet(h, a.coord) || a.text).replace(/\s+/g, " ").trim();
      out.push(`  ${disp(a.coord).padEnd(18)} ${snip.length > 150 ? snip.slice(0, 150) + "…" : snip}${i === 0 ? "   ← the last word" : ""}`);
    });
  } else {
    out.push("", `(no later record on "${query}" after ${win.label} — the window's last word is the story's last word so far)`);
  }
  out.push("", `⬇ headlines NAVIGATE — quotes, counts, and statuses ship from the ▣ records; drill any address for more${win.kind === "day" ? "" : " (a hot day deserves its own read: <D.M.YYYY> 30k)"}.`);
  return red(out.join("\n"));
}
