// Budget-driven frontier expansion for the agent read view (renderTreeView).
// Three things under test:
//   1. headlineOf  — first-sentence extraction, whitespace collapse, 80-char cap.
//   2. estTok      — Hebrew/emoji-aware token estimate (non-ASCII denser than ASCII).
//   3. frontierFill — the budget-driven reveal/expand of a focus node's subtree:
//        total revealed-headline tokens stay within budget; a larger budget
//        reveals strictly MORE; exactly one line per revealed node.
//
// The fill is exercised both as a PURE function (hand-built FrontierNode trees)
// and end-to-end through renderTreeView against a tiny in-memory legos DB.

import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import {
  headlineOf,
  estTok,
  buildFocusTree,
  frontierFill,
  renderTreeView,
  type FrontierNode,
} from "../../src/render/tree-view";

// ── headlineOf ──────────────────────────────────────────────────────────────

test("headlineOf: returns only the first sentence", () => {
  expect(headlineOf("Fixed the collision bug. Then went to lunch. And more.")).toBe(
    "Fixed the collision bug.",
  );
});

test("headlineOf: collapses internal whitespace and trims", () => {
  expect(headlineOf("  shipped   the   dist   today.  rest follows")).toBe("shipped the dist today.");
});

test("headlineOf: the first newline bounds the headline (first line, then sentence)", () => {
  // Reference contract: split on \n FIRST, so a multi-line summary is cut at the
  // first line even if that line has no sentence terminator.
  expect(headlineOf("shipped the\ndist today. rest follows")).toBe("shipped the");
});

test("headlineOf: falls back to the whole first line when there is no sentence end", () => {
  expect(headlineOf("a terse title with no period")).toBe("a terse title with no period");
});

test("headlineOf: caps at 80 chars with a trailing ellipsis", () => {
  // 120 ASCII chars, no sentence punctuation → first line used, then capped.
  const long = "x".repeat(120);
  const h = headlineOf(long);
  expect(h.length).toBe(80);
  expect(h.endsWith("…")).toBe(true);
  expect(h.slice(0, 79)).toBe("x".repeat(79));
});

test("headlineOf: a question/exclamation also ends the sentence", () => {
  expect(headlineOf("Did the fixes work? unclear so far")).toBe("Did the fixes work?");
  expect(headlineOf("Huge win! everything is green now")).toBe("Huge win!");
});

test("headlineOf: empty/null is empty", () => {
  expect(headlineOf(null)).toBe("");
  expect(headlineOf("")).toBe("");
});

// ── estTok ──────────────────────────────────────────────────────────────────

test("estTok: ascii ~= chars/4", () => {
  // 8 ascii chars → round(8/4) = 2
  expect(estTok("abcdefgh")).toBe(2);
});

test("estTok: non-ASCII (Hebrew) is denser per char than ASCII", () => {
  const ascii = "aaaaaaaaaa"; // 10 ascii
  const hebrew = "שלוםשלוםשל"; // 10 hebrew chars
  expect(estTok(hebrew)).toBeGreaterThan(estTok(ascii));
  // explicit: round(10/1.7)=6  vs  round(10/4)=3
  expect(estTok(hebrew)).toBe(6);
  expect(estTok(ascii)).toBe(3);
});

test("estTok: emoji counts as non-ASCII (denser)", () => {
  // emoji code units are > 127 → counted as 'other'
  expect(estTok("📝📝📝📝")).toBeGreaterThan(estTok("ascii"));
});

test("estTok: empty is zero", () => {
  expect(estTok("")).toBe(0);
});

// ── frontierFill (pure) ───────────────────────────────────────────────────────

const headTok = (s: string | null) => estTok(headlineOf(s));

/** Build a balanced FrontierNode tree by hand for pure-fill tests.
 *  depth1Count direct children, each with kidsPer atom grandchildren. */
function makeTree(depth1Count: number, kidsPer: number): FrontierNode[] {
  const roots: FrontierNode[] = [];
  for (let i = 0; i < depth1Count; i++) {
    const kids: FrontierNode[] = [];
    for (let j = 0; j < kidsPer; j++) {
      kids.push({
        coord: `A-${i}-${j}`,
        addr: `1.${i + 1}.${j + 1}`,
        grain: "atom",
        start_ts: 1000 + i * 100 + j,
        end_ts: 1000 + i * 100 + j,
        summary: `atom ${i}.${j} did a specific thing. trailing prose ignored`,
        depth: 2,
        children: [],
      });
    }
    roots.push({
      coord: `S-${i}`,
      addr: `1.${i + 1}`,
      grain: "session",
      start_ts: 1000 + i * 100,
      end_ts: 1099 + i * 100,
      summary: `session ${i} headline. more body here`,
      depth: 1,
      children: kids,
    });
  }
  return roots;
}

/** Sum of display tokens over every revealed node — what renderTreeView emits:
 *  full-summary tokens for buy-back-upgraded nodes, headline tokens otherwise. */
function revealedTokens(roots: FrontierNode[], revealed: Set<string>, full: Set<string>): number {
  const fullTok = (s: string | null) => estTok((s ?? "").replace(/\s+/g, " ").trim());
  let t = 0;
  const walk = (n: FrontierNode) => {
    if (revealed.has(n.coord)) t += full.has(n.coord) ? fullTok(n.summary) : headTok(n.summary);
    n.children.forEach(walk);
  };
  roots.forEach(walk);
  return t;
}

// The focus's DIRECT children are an unconditional baseline (always shown — they
// are the frame the agent navigates). The budget governs EXPANSION beyond that
// baseline only. So the honest invariant is: for any budget at or above the
// baseline cost, no expansion ever pushes `used` past the budget.
const baselineCost = (roots: FrontierNode[]) => roots.reduce((a, r) => a + headTok(r.summary), 0);

test("frontierFill: above the baseline, revealed tokens never exceed the budget", () => {
  const roots = makeTree(4, 5);
  const floor = baselineCost(roots);
  for (const budget of [floor, floor + 10, 80, 200, 1000]) {
    const { revealed, full, used } = frontierFill(roots, budget);
    expect(used).toBeLessThanOrEqual(budget);
    // `used` must equal the actual display cost of everything revealed
    expect(revealedTokens(roots, revealed, full)).toBe(used);
  }
});

test("frontierFill: leftover budget buys headlines back to FULL summaries", () => {
  const roots = makeTree(4, 5);
  // Generous budget: everything expands AND the leftover upgrades to full.
  const { revealed, full, used } = frontierFill(roots, 100_000);
  expect(full.size).toBe(revealed.size); // room for everyone → no truncation left
  expect(used).toBeLessThanOrEqual(100_000);
  // Tight budget just above the floor: nothing (or almost nothing) upgrades —
  // truncation only when the budget genuinely can't afford the full text.
  const floor = baselineCost(roots);
  const tight = frontierFill(makeTree(4, 5), floor);
  expect(tight.used).toBeLessThanOrEqual(floor);
});

test("frontierFill: a sub-baseline budget still shows the baseline (the floor), nothing more", () => {
  const roots = makeTree(4, 5);
  const floor = baselineCost(roots);
  const { revealed, used } = frontierFill(roots, 1); // far below the floor
  // exactly the direct children, no expansion
  expect(used).toBe(floor);
  expect(revealed.size).toBe(roots.length);
});

test("frontierFill: a larger budget reveals strictly more nodes (monotonic)", () => {
  const roots = makeTree(5, 6);
  const small = frontierFill(roots, 20).revealed;
  const big = frontierFill(roots, 100000).revealed;
  expect(big.size).toBeGreaterThan(small.size);
  // everything visible at the small budget stays visible at the larger one
  for (const c of small) expect(big.has(c)).toBe(true);
});

test("frontierFill: direct children are always revealed even at a tiny budget", () => {
  const roots = makeTree(3, 4);
  const { revealed, expanded } = frontierFill(roots, 1); // can't afford to expand anything
  // all 3 direct children revealed...
  for (const r of roots) expect(revealed.has(r.coord)).toBe(true);
  // ...but none expanded (no grandchild revealed)
  for (const r of roots) {
    expect(expanded.has(r.coord)).toBe(false);
    for (const k of r.children) expect(revealed.has(k.coord)).toBe(false);
  }
});

test("frontierFill: a huge budget reveals the entire subtree", () => {
  const roots = makeTree(4, 5);
  const { revealed } = frontierFill(roots, 1_000_000);
  let total = 0;
  const count = (n: FrontierNode) => { total++; expect(revealed.has(n.coord)).toBe(true); n.children.forEach(count); };
  roots.forEach(count);
  expect(total).toBe(4 + 4 * 5); // sessions + atoms
});

test("frontierFill: shallower depth expands before deeper (priority order)", () => {
  // Two sibling sessions; only enough budget to expand ONE of them.
  const roots = makeTree(2, 3);
  const oneExpansion = headTok(roots[0]!.children[0]!.summary) * 3; // cost to expand one session
  const directCost = headTok(roots[0]!.summary) + headTok(roots[1]!.summary);
  const { expanded } = frontierFill(roots, directCost + oneExpansion);
  const expandedSessions = roots.filter((r) => expanded.has(r.coord)).length;
  expect(expandedSessions).toBe(1);
});

// ── renderTreeView end-to-end (in-memory legos DB) ───────────────────────────

/** Minimal legos table sufficient for buildFocusTree/lookup/renderTreeView.
 *  Also an empty raw_events table, as in a real database. */
function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE legos (
    coord TEXT PRIMARY KEY,
    grain TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    state TEXT NOT NULL,
    summary TEXT,
    content TEXT,
    parent_coord TEXT
  )`);
  db.run(`CREATE TABLE raw_events (
    id INTEGER PRIMARY KEY,
    source TEXT,
    type TEXT,
    payload TEXT
  )`);
  const ins = db.prepare(
    `INSERT INTO legos (coord, grain, start_ts, end_ts, state, summary, content, parent_coord)
     VALUES (?, ?, ?, ?, 'done', ?, ?, ?)`,
  );
  // A day (2026-05-29) with two sessions, each with two atoms.
  ins.run("D-2026-05-29", "day", 1000, 9999, "Day 29: shipped the dist and fixed the collision bug.", null, null);
  ins.run("S-1", "session", 1000, 1999, "Session one: build the dist. more body that should be dropped", null, "D-2026-05-29");
  ins.run("S-2", "session", 2000, 2999, "Session two: chase the collision. extra prose", null, "D-2026-05-29");
  ins.run("A-1-1", "atom", 1000, 1100, "wrote the bundler. trailing", "verbatim turns A-1-1", "S-1");
  ins.run("A-1-2", "atom", 1200, 1300, "ran the installer. trailing", "verbatim turns A-1-2", "S-1");
  ins.run("A-2-1", "atom", 2000, 2100, "found the off-by-one. trailing", "verbatim turns A-2-1", "S-2");
  ins.run("A-2-2", "atom", 2200, 2300, "added a regression test. trailing", "verbatim turns A-2-2", "S-2");
  return db;
}

test("renderTreeView: container shows the focus SUMMARY as full content (not raw content)", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026", 100000);
  expect(out).toContain("full content:");
  expect(out).toContain("Day 29: shipped the dist and fixed the collision bug.");
  // breadcrumb + tree header preserved
  expect(out).toContain("you are here:");
  expect(out).toContain("the tree");
});

test("renderTreeView: a tiny budget shows only the day's direct children (sessions), no atoms", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026", 1);
  // sessions present as addresses
  expect(out).toContain("29.5.2026.1");
  expect(out).toContain("29.5.2026.2");
  // their headlines (first sentence only)
  expect(out).toContain("Session one: build the dist.");
  // atoms NOT revealed at a tiny budget
  expect(out).not.toContain("29.5.2026.1.1");
  expect(out).not.toContain("wrote the bundler.");
});

test("renderTreeView: a large budget expands sessions down to their atoms", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026", 100000);
  expect(out).toContain("29.5.2026.1.1");
  expect(out).toContain("wrote the bundler.");
  expect(out).toContain("29.5.2026.2.2");
  expect(out).toContain("added a regression test.");
});

test("renderTreeView: exactly one line per revealed node", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026", 100000);
  // every node address should appear on exactly one tree line.
  const treeBlock = out.split("the tree")[1] ?? "";
  for (const addr of ["29.5.2026.1", "29.5.2026.2", "29.5.2026.1.1", "29.5.2026.1.2", "29.5.2026.2.1", "29.5.2026.2.2"]) {
    // count lines whose first token is exactly this address
    const lines = treeBlock.split("\n").filter((l) => l.trim().startsWith(addr + " ") || l.trim() === addr);
    expect(lines.length).toBe(1);
  }
});

test("renderTreeView: a LARGER budget renders strictly MORE tree lines than a small one", () => {
  const db = makeDb();
  const small = renderTreeView(db, "29.5.2026", 1).split("the tree")[1]!.split("\n").filter((l) => l.trim()).length;
  const big = renderTreeView(db, "29.5.2026", 100000).split("the tree")[1]!.split("\n").filter((l) => l.trim()).length;
  expect(big).toBeGreaterThan(small);
});

test("renderTreeView: a leaf (atom) shows verbatim content, no tree", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026.1.1");
  expect(out).toContain("▣ ON THE RECORD");
  expect(out).toContain("verbatim turns A-1-1");
  expect(out).not.toContain("the tree");
});

test("renderTreeView: budget is optional (2-arg call still works)", () => {
  const db = makeDb();
  const out = renderTreeView(db, "29.5.2026"); // default budget
  expect(out).toContain("full content:");
  expect(out).toContain("the tree");
});
