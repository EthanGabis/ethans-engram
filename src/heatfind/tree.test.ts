import { expect, test } from "bun:test";
import { buildChildren, combineMinP, modeOf, lexicalHits, renderHeat, type NodeRow, type AtomText } from "./tree.ts";
import { select } from "./select.ts";

// synthetic tree: week W ← days D1,D2 (by weekOf); D1 ← atoms A1,A2; D2 ← atom A3
const nodes: NodeRow[] = [
  { coord: "W", parent: null, grain: "week", start_ts: 0 },
  { coord: "D1", parent: null, grain: "day", start_ts: 100 },
  { coord: "D2", parent: null, grain: "day", start_ts: 200 },
  { coord: "A1", parent: "D1", grain: "atom", start_ts: 110 },
  { coord: "A2", parent: "D1", grain: "atom", start_ts: 120 },
  { coord: "A3", parent: "D2", grain: "atom", start_ts: 210 },
];
const weekOf = (_ts: number) => "W";
const pById = new Map<string, number>([["A1", 1e-4], ["A2", 0.5], ["A3", 0.3], ["D1", 0.2], ["D2", 0.8], ["W", 0.9]]);

test("buildChildren: parent chain + day→week containment", () => {
  const ch = buildChildren(nodes, weekOf);
  expect((ch.get("W") ?? []).sort()).toEqual(["D1", "D2"]);
  expect((ch.get("D1") ?? []).sort()).toEqual(["A1", "A2"]);
  expect(ch.get("D2")).toEqual(["A3"]);
});

test("combineMinP: a node's heat = hottest node in its subtree (needle bubbles up)", () => {
  const { combined, descCombined } = combineMinP(nodes, pById, weekOf);
  expect(combined.get("D1")).toBe(1e-4); // A1 buried inside lights D1
  expect(combined.get("W")).toBe(1e-4);  // …and the whole week
  expect(combined.get("D2")).toBe(0.3);  // A3 is D2's best
  expect(descCombined.get("D1")).toBe(1e-4);
  expect(descCombined.get("D2")).toBe(0.3);
});

test("modeOf: read when own ≥ subtree, drill when a descendant is hotter", () => {
  const { descCombined } = combineMinP(nodes, pById, weekOf);
  expect(modeOf("D1", pById, descCombined)).toBe("drill"); // own 0.2 worse than A1 1e-4
  expect(modeOf("W", pById, descCombined)).toBe("drill");
  expect(modeOf("A1", pById, descCombined)).toBe("read");  // a leaf hit
  expect(modeOf("A2", pById, descCombined)).toBe("read");
});

test("lexicalHits: contiguous substring → SET of all matching coords (no dedup); silent on paraphrase", () => {
  const atoms: AtomText[] = [
    { coord: "x1", text: "Ethan replied to Dana Cole by email", start_ts: 100 },
    { coord: "x2", text: "a discussion about recursive clustering", start_ts: 200 },
    { coord: "x3", text: "Dana Cole sent a link", start_ts: 300 },
    { coord: "x1b", text: "later: Dana Cole again", start_ts: 150 },
  ];
  const hits = lexicalHits("Dana Cole", atoms);
  expect([...hits].sort()).toEqual(["x1", "x1b", "x3"]); // ALL three matches — no per-day dedup
  expect(hits.has("x2")).toBe(false);
  expect(lexicalHits("the recursive clustering algorithm", atoms).size).toBe(0); // not a verbatim phrase → empty
});

test("renderHeat: ★ in-line, heat NUMBER + ↓drill + SUMMARY on the map, no bar, heat-order", () => {
  const scored = nodes.map((n) => ({ item: n, p: pById.get(n.coord) ?? 1 }));
  const sel = select(scored);
  expect(sel.abstain).toBe(false);
  const s = renderHeat({
    query: "dana", nodes, pById, selection: sel, weekOf,
    displayCoord: (c) => c, summaryOf: (c) => "summary-of-" + c, exact: new Set(["A2"]), exactCount: 1, order: "heat",
  });
  expect(s).toContain("★ A2");          // exact match flagged in-line (not a separate block)
  expect(s).toMatch(/heat\s+4\.0/);     // A1 p=1e-4 → heat 4.0 (higher = hotter)
  expect(s).toContain("↓4.0");          // W's hottest descendant (A1) → drill marker
  expect(s).toContain("summary-of-A1"); // the node's distilled summary is ON the map
  expect(s).not.toMatch(/[█▏▎▍▌▋▊▉]/);  // no ASCII bar
  expect(s).not.toContain("→ warmest"); // no warmest pointer
  expect(s.indexOf("A1")).toBeLessThan(s.indexOf("A2")); // heat order: A1 (1e-4) before A2 (0.5)
});

test("renderHeat: windowed → chronological order (oldest first) + window label", () => {
  const scored = nodes.map((n) => ({ item: n, p: pById.get(n.coord) ?? 1 }));
  const sel = select(scored);
  const s = renderHeat({ query: "x", nodes, pById, selection: sel, weekOf, displayCoord: (c) => c, order: "chrono", windowLabel: "Feb 2025" });
  expect(s).toContain("· Feb 2025");                       // window label in the header
  expect(s.indexOf("W")).toBeLessThan(s.indexOf("A3"));    // W (ts 0) before A3 (ts 210)
});

test("renderHeat: abstain with no exact matches → date-drill nudge (not 'likely not in memory')", () => {
  const cold = nodes.map((n) => ({ item: n, p: 0.8 }));
  const sel = select(cold);
  expect(sel.abstain).toBe(true);
  const s = renderHeat({ query: "quantum", nodes, pById: new Map(cold.map((c) => [c.item.coord, c.p])), selection: sel, weekOf, displayCoord: (c) => c });
  expect(s).toContain("no strong keyword match");
  expect(s).toContain("read that whole period directly");   // nudges date-navigation instead of surrender
  expect(s).not.toContain("likely not in memory");
});

test("renderHeat: exact match shows even when the semantic layer abstains (guaranteed visible)", () => {
  const cold = nodes.map((n) => ({ item: n, p: 0.8 }));
  const sel = select(cold);
  expect(sel.abstain).toBe(true);
  const s = renderHeat({
    query: "health check", nodes, pById: new Map(cold.map((c) => [c.item.coord, c.p])),
    selection: sel, weekOf, displayCoord: (c) => c,
    exact: new Set(["A3"]), exactCount: 1, // A3 is a real node (atom under D2)
  });
  expect(s).toContain("★ A3");                            // shown despite the semantic abstain
  expect(s).not.toContain("no strong keyword match");
});

test("renderHeat: contentOf shows verbatim under the hottest ATOM rows only, with a truncation flag", () => {
  const scored = nodes.map((n) => ({ item: n, p: pById.get(n.coord) ?? 1 }));
  const sel = select(scored);
  const longText = "z".repeat(900); // > ATOM_CONTENT_CAP (800)
  const content = new Map<string, string>([["A1", "congee with dried scallops"], ["A2", "short atom"], ["D1", "DAY-CONTENT-MUST-NOT-SHOW"], ["A3", longText]]);
  const s = renderHeat({
    query: "dana", nodes, pById, selection: sel, weekOf,
    displayCoord: (c) => c, summaryOf: (c) => "sum-" + c, contentOf: (c) => content.get(c) ?? "", order: "heat",
  });
  expect(s).toContain("congee with dried scallops");      // hottest atom (A1) → verbatim content on the map
  expect(s).not.toContain("DAY-CONTENT-MUST-NOT-SHOW");   // a DAY never shows content (atoms only)
  expect(s).toContain("↳ truncated — read A3");           // the long atom is flagged + points at its coord
  expect(s).not.toContain(longText);                      // full 900-char text not dumped (capped at 800)
});
