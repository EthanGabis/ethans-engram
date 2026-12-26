// Unified agent-facing view at a date-coord: a "you are here" breadcrumb, the
// node's full content with citations that resolve to tree coords, and the tree
// with the current node marked in place (rooted at its parent, so siblings
// show). At an atom (leaf) the verbatim messages are shown instead of a tree.
//
// Coord scheme + resolver live in ./tree-coord. This module is pure rendering;
// it reads via that resolver + parent_coord child queries. Returns a string.

import type { Database } from "bun:sqlite";
import { fmtLocalHM, asofCutoff } from "../clock";
import { lookup, legoCoordToDate, legoToDateCoord, parseTreeCoord, type LegoNode } from "./tree-coord";
import { notesAt } from "../db/notes";
import { redact } from "./redact";

// A tree LABEL = the node's FULL summary (whitespace collapsed, never clipped).
const labelOf = (s: string | null, _max = 0): string => (s ?? "").replace(/\s+/g, " ").trim();
// leaf vs container marker
const glyphOf = (grain: string) => (grain === "atom" ? "·" : "▸");
const full = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/** A tree LINE = the node's first sentence only, whitespace-collapsed, ≤80 chars.
 *  The frontier renderer shows one of these per revealed node (not the full summary).
 *  Abbreviation periods (Dr./Ms./Prof./e.g.…) are NOT sentence ends — without the
 *  guard, a summary starting "Dr. Elias Romero…" headlines as just "Dr." (seen live
 *  on the map view, 2026-08-08). */
export function headlineOf(s: string | null): string {
  if (!s) return "";
  const flat = (s.split(/\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  const ABBR_END = /\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|etc|approx|No|e\.g|i\.e)\.$/i;
  let h = flat;
  const re = /[.!?](?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(flat))) {
    const cand = flat.slice(0, m.index + 1);
    if (ABBR_END.test(cand)) continue; // abbreviation period — keep scanning for the real end
    h = cand;
    break;
  }
  h = h.trim();
  if (h.length > 80) h = h.slice(0, 79) + "…";
  return h;
}

/** Hebrew/emoji-aware token estimate. ASCII packs ~4 chars/token; non-ASCII
 *  (Hebrew, emoji) is far denser at ~1.7 chars/token. */
export function estTok(s: string): number {
  if (!s) return 0;
  let ascii = 0, other = 0;
  for (let i = 0; i < s.length; i++) (s.charCodeAt(i) < 128 ? ascii++ : other++);
  return Math.round(ascii / 4 + other / 1.7);
}

const COLS = "coord, grain, start_ts, end_ts, summary, content";
const kidsOf = (db: Database, c: string): LegoNode[] =>
  db.prepare(`SELECT ${COLS} FROM legos WHERE parent_coord = ? AND state = 'done' ORDER BY start_ts`).all(c) as LegoNode[];
function countAtoms(db: Database, c: string): number {
  const ks = kidsOf(db, c);
  return ks.length === 0 ? 1 : ks.reduce((a, k) => a + (k.grain === "atom" ? 1 : countAtoms(db, k.coord)), 0);
}
const timeOf = (r: LegoNode) =>
  r.grain === "day" || r.grain === "week" ? "" : r.end_ts > r.start_ts + 60 ? `${fmtLocalHM(r.start_ts)}-${fmtLocalHM(r.end_ts)} ` : `${fmtLocalHM(r.start_ts)} `;
const cntOf = (db: Database, r: LegoNode) => (r.grain !== "atom" ? `(${countAtoms(db, r.coord)}) ` : "");

export function breadcrumb(coord: string): string {
  const tc = parseTreeCoord(coord);
  if (!tc) return coord;
  const date = `${tc.d}.${tc.m}.${tc.y}`;
  if (tc.kind === "week") return `memory  ›  [W.${date}]`;
  const segs = [`W.${date}`, date];
  let acc = date;
  for (const p of tc.path) { acc = `${acc}.${p}`; segs.push(acc); }
  const last = segs[segs.length - 1]!;
  return segs.map((s) => (s === last ? `[${s}]` : s)).join("  ›  ");
}

const childDisp = (parentCoord: string, parentGrain: string, child: LegoNode, i: number) =>
  parentGrain === "week" ? (legoCoordToDate(child.coord) ?? child.coord) : `${parentCoord}.${i + 1}`;

// ── Budget-driven frontier expansion ───────────────────────────────────────
// The focus node's subtree, expanded outward from its direct children until a
// token budget is exhausted. Depth-agnostic: a shallow wide day and a deep
// narrow thread both shape themselves to the same budget. Every revealed node
// is ONE headline line; the focus's full summary is shown separately, above.

export interface FrontierNode {
  coord: string;       // raw lego coord (for notesAt etc.)
  addr: string;        // display address (date-coord path or week→date)
  grain: string;
  start_ts: number;
  end_ts: number;
  summary: string | null;
  content?: string | null; // atom ▣ record layer — inlined by the record tier when budget allows
  depth: number;       // focus's direct children = 1
  children: FrontierNode[];
}

/** Build the focus node's subtree as FrontierNodes, assigning display addresses
 *  via the existing childDisp/`${parent}.${i+1}` scheme and a depth per level.
 *  `focusCoord` is the focus's display address; `r.children` are its kids. */
export function buildFocusTree(
  db: Database,
  focusCoord: string,
  focusGrain: string,
  directChildren: LegoNode[],
): FrontierNode[] {
  const build = (child: LegoNode, addr: string, depth: number): FrontierNode => {
    const node: FrontierNode = {
      coord: child.coord,
      addr,
      grain: child.grain,
      start_ts: child.start_ts,
      end_ts: child.end_ts,
      summary: child.summary,
      content: child.content,
      depth,
      children: [],
    };
    if (child.grain !== "atom") {
      const kids = kidsOf(db, child.coord);
      node.children = kids.map((k, j) => build(k, `${addr}.${j + 1}`, depth + 1));
    }
    return node;
  };
  return directChildren.map((c, i) => build(c, childDisp(focusCoord, focusGrain, c, i), 1));
}

const headTok = (s: string | null): number => estTok(headlineOf(s));
/** Cost to expand a node = the headline tokens of all its direct children. */
const expandCost = (n: FrontierNode): number => n.children.reduce((a, c) => a + headTok(c.summary), 0);

/** A node's FULL summary as one display line (whitespace-collapsed, no clip). */
export function fullLineOf(s: string | null): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}
const fullTok = (s: string | null): number => estTok(fullLineOf(s));

export interface FrontierFill {
  revealed: Set<string>;  // coords shown as a headline line
  expanded: Set<string>;  // coords whose children were revealed
  full: Set<string>;      // revealed coords upgraded headline → full summary (leftover budget)
  records: Set<string>;   // revealed ATOMS upgraded to inline ▣ record content (record tier)
  used: number;           // estimated tokens consumed by all revealed headlines
}

/** Per-atom ceiling for the record tier — a pathology guard only. Records inline WHOLE
 *  (budget permitting): head-slices miss what matters — the Aug-18 gate line sat at char
 *  7,879 of a 9,361-char minutes atom, beyond any sane fixed cap. The zoom dial (budget)
 *  decides how many records fit; this ceiling only stops a degenerate mega-atom. */
const RECORD_INLINE_CAP = 10_000;
const recordSlice = (s: string): string =>
  s.length > RECORD_INLINE_CAP ? s.slice(0, RECORD_INLINE_CAP).trimEnd() + "…" : s;

/** Frontier expansion: start with the focus's direct children revealed, then
 *  repeatedly expand the highest-priority revealed-but-unexpanded NON-atom node
 *  whose expansion fits the remaining budget. Priority: shallower depth FIRST,
 *  then most-recent end_ts FIRST. Pure — no I/O, fully unit-testable.
 *  `cmp` (optional) overrides the priority — the windowed map passes a topic-heat
 *  comparator so the SAME budget mechanics steer expansion, summary upgrades AND
 *  ▣ record inlining toward the hot subtrees (one mechanism, new meaning).
 *  `reserve` (optional) walls off budget the expansion/upgrade phases may not touch,
 *  guaranteeing the record tier gets it — on a window much bigger than its budget,
 *  headline expansion otherwise consumes everything and zero records inline. */
export function frontierFill(roots: FrontierNode[], budget: number, cmp?: (a: FrontierNode, b: FrontierNode) => number, reserve: number = 0): FrontierFill {
  const revealed = new Set<string>();
  const expanded = new Set<string>();
  // flatten the whole subtree once for candidate scanning
  const all: FrontierNode[] = [];
  const flatten = (n: FrontierNode) => { all.push(n); n.children.forEach(flatten); };
  roots.forEach(flatten);

  let used = 0;
  for (const root of roots) { revealed.add(root.coord); used += headTok(root.summary); }

  // priority: shallower depth first, then most-recent end_ts first (or caller's cmp)
  const cands = all.slice().sort(cmp ?? ((a, b) => (a.depth - b.depth) || (b.end_ts - a.end_ts)));
  let progress = true;
  while (progress) {
    progress = false;
    for (const n of cands) {
      if (n.grain === "atom") continue;
      if (expanded.has(n.coord) || !revealed.has(n.coord)) continue;
      const cost = expandCost(n);
      if (cost === 0) { expanded.add(n.coord); continue; } // no kids → mark done, no budget
      if (used + cost <= budget - reserve) {
        used += cost;
        expanded.add(n.coord);
        for (const c of n.children) revealed.add(c.coord);
        progress = true;
      }
    }
  }

  // Buy-back pass: nothing else can expand, so spend leftover budget upgrading
  // revealed headlines to their FULL summaries (same priority order). The
  // summaries sit intact in the DB — truncation is purely a display economy,
  // so when the budget has room, show the real thing.
  const full = new Set<string>();
  for (const n of cands) {
    if (!revealed.has(n.coord)) continue;
    const upgrade = fullTok(n.summary) - headTok(n.summary);
    if (upgrade <= 0) { full.add(n.coord); continue; } // already whole in headline form
    if (used + upgrade <= budget - reserve) {
      used += upgrade;
      full.add(n.coord);
    }
  }

  // RECORD tier (2026-08-08): after summary upgrades, leftover budget upgrades revealed
  // ATOMS to their ▣ record layer — the verbatim content the narration was written FROM,
  // inlined under the atom's row. This is what makes "records testify" affordable: before
  // this, a 30k day read served ZERO record text (measured: the Aug-18 gate line never
  // appeared) and testimony cost one blind leaf-visit per record.
  const records = new Set<string>();
  for (const n of cands) {
    if (n.grain !== "atom" || !revealed.has(n.coord)) continue;
    const c = (n.content ?? "").trim();
    if (!c || c === (n.summary ?? "").trim()) continue;
    const cost = estTok(recordSlice(c));
    if (used + cost <= budget) { used += cost; records.add(n.coord); }
  }

  return { revealed, expanded, full, records, used };
}

/** Emit the filled frontier in DFS/tree order — one headline line per revealed
 *  node, indented by depth. Reuses glyphOf/timeOf and the precomputed addresses.
 *  `deco` (optional, windowed map): per-node line decoration — `pre` prepends a
 *  column before the address (heat glyph), `mark` replaces the grain marker
 *  (★ exact / ☆ word-match atoms). Exported for the heat-steered map view. */
export type FrontierDeco = (n: FrontierNode) => { pre?: string; mark?: string };
export function renderFrontier(roots: FrontierNode[], fill: FrontierFill, out: string[], deco?: FrontierDeco): void {
  const line = (n: FrontierNode, indent: string) => {
    if (!fill.revealed.has(n.coord)) return;
    const text = fill.full.has(n.coord) ? fullLineOf(n.summary) : headlineOf(n.summary);
    const d = deco?.(n) ?? {};
    out.push(`${indent}${d.pre ?? ""}${n.addr.padEnd(16)}${d.mark ?? glyphOf(n.grain)} ${timeOf(n as unknown as LegoNode)}${text}`);
    if (n.grain === "atom" && fill.records.has(n.coord)) {
      const c = recordSlice((n.content ?? "").trim());
      const ls = c.split("\n");
      out.push(`${indent}   ▣ ${ls[0] ?? ""}`);
      for (const l of ls.slice(1)) out.push(`${indent}     ${l}`);
      if (((n.content ?? "").trim()).length > RECORD_INLINE_CAP) out.push(`${indent}     ↳ read ${n.addr} for the full record`);
    }
    if (fill.expanded.has(n.coord)) for (const c of n.children) line(c, indent + "  ");
  };
  for (const root of roots) line(root, "");
}

/** The weeks of a calendar month as depth-1 FrontierNode roots (each with its day
 *  subtree one level deeper) — the month view's skeleton, extracted so the windowed
 *  map can render the SAME structure heat-steered. Returns null when no week overlaps. */
export function buildMonthRoots(db: Database, year: number, month: number): FrontierNode[] | null {
  const start = Math.floor(Date.UTC(year, month - 1, 1) / 1000);
  const end = Math.floor(Date.UTC(month === 12 ? year + 1 : year, month % 12, 1) / 1000);
  const cut = asofCutoff();
  const cutSql = cut != null ? " AND start_ts < ?" : "";
  const weeks = db
    .query(`SELECT coord, grain, start_ts, end_ts, summary, content FROM legos
             WHERE grain='week' AND start_ts < ? AND end_ts > ?${cutSql} ORDER BY start_ts ASC`)
    .all(...(cut != null ? [end, start, cut] : [end, start])) as LegoNode[];
  if (weeks.length === 0) return null;
  const deepen = (n: FrontierNode): void => { n.depth += 1; n.children.forEach(deepen); };
  return weeks.map((w) => {
    const weekDate = legoCoordToDate(w.coord) ?? w.coord;
    const r = lookup(db, weekDate);
    const dayNodes = r ? buildFocusTree(db, weekDate, "week", r.children) : [];
    dayNodes.forEach(deepen);
    return {
      coord: w.coord, addr: weekDate, grain: "week",
      start_ts: w.start_ts, end_ts: w.end_ts, summary: w.summary, content: w.content,
      depth: 1, children: dayNodes,
    };
  });
}

/** Render a node + its direct children as tree lines, rooted at `dateCoord`.
 *  Used by the note view to show each connected thread as its own small tree. */
export function renderSubtree(db: Database, dateCoord: string): string[] {
  const r = lookup(db, dateCoord);
  if (!r) return [`${dateCoord}   (not found)`];
  const out = [`${dateCoord.padEnd(16)}${glyphOf(r.node.grain)} ${timeOf(r.node)}${cntOf(db, r.node)}${labelOf(r.node.summary)}`];
  r.children.forEach((k, i) => {
    const kc = r.node.grain === "week" ? (legoCoordToDate(k.coord) ?? k.coord) : `${dateCoord}.${i + 1}`;
    const last = i === r.children.length - 1;
    out.push(`${kc.padEnd(16)}    ${last ? "└─ " : "├─ "}${glyphOf(k.grain)} ${timeOf(k)}${cntOf(db, k)}${labelOf(k.summary)}`);
  });
  return out;
}

/** The atom-leaf record header — the serve's ground layer, framed with the weight it
 *  deserves: what follows is verbatim source material, the quotable gold. Every quote,
 *  count, and status should ship from under this line. */
export const RECORD_HEADER = `▣ ON THE RECORD — verbatim from the source. Quotes, counts, and statuses ship from HERE:`;

/** The agent notes attached to a node, as output lines; empty when there are none. */
function notesHere(db: Database, coord: string): string[] {
  const notes = notesAt(db, coord);
  if (notes.length === 0) return [];
  return ["", `📝 notes here:`, ...notes.map((n) => {
    const conn = n.edges.length > 1 ? `  (connects ${n.edges.length})` : "";
    return `   • ${n.text.replace(/\s+/g, " ").trim()}${conn}`;
  })];
}

/** Render the unified view at a date-coord. Returns plain text (agent reads it).
 *  `budget` (≈ token budget for the expanded subtree) shapes how deep/wide the
 *  frontier grows; optional so existing 2-arg callers keep working. */
export function renderTreeView(db: Database, coord: string, budget: number = 2500): string {
  const r = lookup(db, coord);
  if (!r) return `not found: ${coord}`;
  const out: string[] = [];
  out.push(`you are here:  ${breadcrumb(coord)}`, "");

  // LEAF: a node with no children → show its verbatim content, no tree.
  // RECORD HEADER (2026-08-08): this is the memory's strongest layer — the deterministic
  // verbatim render the narration was written FROM. The header sells that weight to the
  // reader: summaries above navigate; THIS testifies. Detectors below and the fallback
  // wrapper key on RECORD_HEADER — keep them in sync.
  if (r.children.length === 0) {
    out.push(RECORD_HEADER, r.node.content || r.node.summary || "(empty)", ...notesHere(db, r.node.coord));
    return redact(out.join("\n"));
  }

  // CONTAINER: the focus's full content is its roll-up SUMMARY (not raw content).
  out.push(`full content:`, "");
  out.push(full(r.node.summary));
  // acid25 (the Beacon lesson, thrice-billed): a narrated summary can smooth an arc into
  // a completion that never completed ("resent the full text"). The caution rides
  // DIRECTLY under the paragraph that carries the authority, and speaks to statuses —
  // the bottom footer already covers details/counts.
  out.push(`(a summary can smooth an arc — completions, deliveries, and statuses ship from the ▣ records below, never from this paragraph)`);

  out.push(...notesHere(db, r.node.coord));

  // The tree below the focus: a budget-driven frontier expansion of its subtree.
  out.push("", `the tree  (▸ cluster · = atom · headline per node):`);
  const roots = buildFocusTree(db, coord, r.node.grain, r.children);
  const fill = frontierFill(roots, budget);
  renderFrontier(roots, fill, out);

  // SUMMARY footer (2026-06-30): this node is a roll-up, not a leaf — its summary smooths away
  // specifics and omits granular events, so for verbatim detail or an exact count the agent must
  // DRILL a child, never answer those from the summary. (The leaf/atom path shows the ▣ ON THE RECORD layer.)
  out.push("", `⬇ this is a ${r.node.grain} SUMMARY (roll-up) — for a verbatim detail or a "how many" count, drill one of the child addresses listed above; don't read those off this summary.`);

  return redact(out.join("\n"));
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/** Synthetic MONTH view (`engram 4.2025`): the weeks overlapping a calendar
 *  month, rendered as a budget-driven tree ONE LEVEL ABOVE the week view. There
 *  is no month lego — the weeks are gathered by date range and become the focus's
 *  children, then the SAME frontierFill + renderFrontier shape depth to the
 *  budget, exactly like every other read. Each week row carries its `W.<date>`
 *  address so the agent drills straight in (then down to days / atoms).
 *  Returns "not found: M.YYYY" when no week overlaps → caller's fallback path. */
export function renderMonthView(db: Database, year: number, month: number, budget: number = 2500): string {
  // Month span + as-of clipping live in buildMonthRoots (shared with the windowed map).
  const label = `${month}.${year}`;
  const roots = buildMonthRoots(db, year, month);
  if (!roots) return `not found: ${label}`;

  const out: string[] = [];
  out.push(`you are here:  memory  ›  [${label}]`, "");
  out.push(`full content:`, "");
  out.push(`${MONTH_NAMES[month - 1]} ${year} — ${roots.length} week${roots.length > 1 ? "s" : ""} of memory.`);
  out.push("", `the tree  (▸ cluster · = atom · headline per node):`);
  const fill = frontierFill(roots, budget);
  renderFrontier(roots, fill, out);
  return redact(out.join("\n"));
}

/** THE YEAR SPINE — `engram <year> [budget]`: the whole year, one line per day, in ONE
 *  serve. The query-independent sweep: every thread's headline scrolls past whether or
 *  not any question named it (map is query-shaped; the spine is not). Replaces the
 *  12-call month walk (~42k tok) with one ~6-9k serve. Budget-driven density: all-day
 *  headlines when they fit, else week headlines. Headlines NAVIGATE — facts ship from
 *  the ▣ records under any date. */
export function renderYearSpine(db: Database, year: number, budget: number = 8000): string {
  const start = Math.floor(Date.UTC(year, 0, 1) / 1000);
  const end = Math.floor(Date.UTC(year + 1, 0, 1) / 1000);
  const cut = asofCutoff();
  const cutSql = cut != null ? " AND start_ts < ?" : "";
  const args: number[] = cut != null ? [start, end, cut] : [start, end];
  const days = db
    .query(`SELECT ${COLS} FROM legos WHERE grain='day' AND state='done' AND start_ts >= ? AND start_ts < ?${cutSql} ORDER BY start_ts ASC`)
    .all(...args) as LegoNode[];
  if (days.length === 0) return `not found: ${year}`;

  const head = `${year} — the year at a glance  (headlines NAVIGATE — the data lives in the ▣ records under any date; drill a date, or map a topic):`;
  const dayLines: string[] = [];
  let lastMonth = -1;
  let dayTok = estTok(head);
  for (const d of days) {
    const m = new Date(d.start_ts * 1000).getUTCMonth();
    if (m !== lastMonth) {
      lastMonth = m;
      const sep = `— ${MONTH_NAMES[m]} —`;
      dayLines.push("", sep);
      dayTok += estTok(sep);
    }
    const date = legoCoordToDate(d.coord) ?? d.coord;
    const line = `  ${date.padEnd(11)} ${headlineOf(d.summary)}`;
    dayLines.push(line);
    dayTok += estTok(line);
  }
  if (dayTok <= budget) return redact([head, ...dayLines].join("\n"));

  // Over budget → week density: one line per narrated week.
  const weeks = db
    .query(`SELECT ${COLS} FROM legos WHERE grain='week' AND state='done' AND start_ts < ? AND end_ts > ?${cutSql} ORDER BY start_ts ASC`)
    .all(...(cut != null ? [end, start, cut] : [end, start])) as LegoNode[];
  const out = [head.replace("one line per day", "one line per week")];
  for (const w of weeks) {
    const date = legoCoordToDate(w.coord) ?? w.coord;
    out.push(`  ${(`W.${date}`).replace(/^W\.W\./, "W.").padEnd(13)} ${headlineOf(w.summary)}`);
  }
  out.push("", `(week density — pass a bigger budget for one line per day: ${year} 10k)`);
  return redact(out.join("\n"));
}

// ── Tree read chokepoint: budget + fallback-to-latest ───────────────────────

/** Approx unix-seconds for a dotted date-coord (29.5.2026 / W.24.5.2026 / .2.3).
 *  Noon-UTC of the date part — enough to bucket "nearest day/week ≤ requested".
 *  null when the coord isn't a date-coord (e.g. a raw lego coord that didn't
 *  resolve — those still get the "latest narrated" arm). */
function tsOfDateCoord(coord: string): number | null {
  const tc = parseTreeCoord(coord);
  if (!tc) return null;
  return Math.floor(Date.UTC(tc.y, tc.m - 1, tc.d, 12, 0, 0) / 1000);
}

/**
 * The CLI's single read chokepoint. Render the unified tree at `dottedCoord`.
 * If the node isn't in the DB (renderTreeView returns a `"not found:"` string),
 * fall back to the nearest available memory rather than handing the agent a bare
 * "not found:" — nearest day/week lego with start_ts ≤ the requested date, else
 * the single most-recent narrated lego. The fallback render is prefixed with ONE
 * orientation line so the agent knows it asked for X and got the nearest thing.
 *
 * Lives here (not in the CLI) so both index.ts and src/cli/commands/* (e.g.
 * buildInjection in snapshot-render.ts, reachable from handlers.ts) can import it
 * without a CLI↔handlers cycle.
 */
export function renderTreeViewWithFallback(
  db: Database,
  dottedCoord: string,
  budget?: number,
): string {
  const out = renderTreeView(db, dottedCoord, budget);

  // Determine whether a fallback is needed:
  // (a) coord not found in DB, OR
  // (b) coord IS a container (non-atom) but rendered as an empty leaf — which
  //     happens when the day/cluster exists in the lego table yet has no
  //     state='done' children (e.g. today mid-re-narration). The leaf branch
  //     produces "▣ ON THE RECORD…\n(empty)" in that case (content AND summary both
  //     null/empty on the container). Atoms legitimately show the record header
  //     with real content; containers with real content are also valid (a day
  //     seeded with content but no atom children shows verbatim + content — valid).
  //     Only a container showing "(empty)" is the degenerate case to fall back from.
  const r = lookup(db, dottedCoord);
  const isContainer = !!r && r.node.grain !== "atom";
  const renderedEmptyLeaf = out.includes(RECORD_HEADER) && out.includes("(empty)");
  const needFallback = out.startsWith("not found:") || (isContainer && renderedEmptyLeaf);
  if (!needFallback) return out;

  // Resolve a fallback target lego. Prefer the nearest day/week at-or-before the
  // requested date; if we can't date the coord (raw coord, no match), or nothing
  // sits at-or-before it, fall to the latest narrated lego of any grain.
  // In both cases we iterate candidates (most-recent first) and pick the FIRST one
  // whose renderTreeView is non-empty (no "not found:" and no record-header-only leaf).
  const reqTs = tsOfDateCoord(dottedCoord);
  // AS-OF cutoff: in simulated mode the fallback must never land on a node dated on/after "now".
  const cut = asofCutoff();
  const cutSql = cut != null ? " AND start_ts < ?" : "";
  const cutArg: number[] = cut != null ? [cut] : [];

  type FbRow = { coord: string; grain: string; start_ts: number };

  // Build candidate list: day-grain first (richer full content), then week-grain.
  // Within each grain, most-recent start_ts first. This ensures a day view beats
  // a week view that covers the same date range (e.g. Sunday = both yesterday day
  // and the week that started that Sunday would otherwise tie on start_ts).
  const candidates: FbRow[] = [];
  if (reqTs !== null) {
    const dayRows = db
      .prepare(
        `SELECT coord, grain, start_ts FROM legos
         WHERE grain = 'day' AND state='done' AND start_ts <= ?${cutSql}
         ORDER BY start_ts DESC LIMIT 10`,
      )
      .all(reqTs, ...cutArg) as FbRow[];
    const weekRows = db
      .prepare(
        `SELECT coord, grain, start_ts FROM legos
         WHERE grain = 'week' AND state='done' AND start_ts <= ?${cutSql}
         ORDER BY start_ts DESC LIMIT 5`,
      )
      .all(reqTs, ...cutArg) as FbRow[];
    candidates.push(...dayRows, ...weekRows);
  }
  if (candidates.length === 0) {
    const latestRows = db
      .prepare(
        `SELECT coord, grain, start_ts FROM legos
         WHERE state='done' AND summary IS NOT NULL AND summary != ''${cutSql}
         ORDER BY start_ts DESC LIMIT 10`,
      )
      .all(...cutArg) as FbRow[];
    candidates.push(...latestRows);
  }

  for (const fb of candidates) {
    const fbDotted = legoToDateCoord(db, fb.coord) ?? legoCoordToDate(fb.coord) ?? fb.coord;
    const body = renderTreeView(db, fbDotted, budget);
    // Skip candidates that are themselves degenerate: not found, or a container that
    // only shows "(empty)" verbatim (no done children, no real content/summary).
    // A node with the record header + actual text is valid — don't skip it.
    const bodyDegenerate =
      body.startsWith("not found:") ||
      (body.includes(RECORD_HEADER) && body.includes("(empty)"));
    if (bodyDegenerate) continue;
    // A far-off "nearest available" almost always means the agent typed the wrong date (often the
    // wrong YEAR). Make the redirect LOUD and put it BEFORE the content so the agent re-checks
    // instead of silently reading — and answering from — a totally different period (2026-06-30).
    const gapDays = reqTs != null ? Math.abs(reqTs - fb.start_ts) / 86400 : 0;
    if (gapDays > 10) {
      return `⚠ NEAREST-AVAILABLE IS ${Math.round(gapDays)} DAYS OFF — you asked for ${dottedCoord}, but the closest narrated memory is ${fbDotted}. That gap usually means a wrong date (check the YEAR). Do NOT answer from the content below until you confirm the date; re-read the date you actually meant.\n\n(nearest available — you asked for ${dottedCoord})\n\n${body}`;
    }
    return `(nearest available — you asked for ${dottedCoord})\n\n${body}`;
  }

  // No suitable fallback found — return the original output unchanged.
  return out;
}
