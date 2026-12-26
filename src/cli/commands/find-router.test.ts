import { expect, test } from "bun:test";
import { renderFindOrHeat } from "./find";

// The router decides keyword-vs-heatfind; deps are injected so we test the
// decision without a real vector index or Ollama. db is never touched here.
const db = {} as any;

test("no index → keyword floor (never probes Ollama or heat)", async () => {
  const out = await renderFindOrHeat(db, "q", 5, {
    indexed: () => false,
    reachable: async () => { throw new Error("should not probe Ollama"); },
    heat: async () => { throw new Error("should not run heatfind"); },
    keyword: (_d, q, l) => `KEYWORD:${q}:${l}`,
  });
  expect(out).toBe("KEYWORD:q:5");
});

test("indexed + Ollama up → heatfind", async () => {
  const out = await renderFindOrHeat(db, "q", undefined, {
    indexed: () => true,
    reachable: async () => true,
    heat: async (_d, q) => `HEAT:${q}`,
    keyword: () => "KEYWORD",
  });
  expect(out).toBe("HEAT:q");
});

test("indexed but Ollama down → keyword floor", async () => {
  const out = await renderFindOrHeat(db, "q", undefined, {
    indexed: () => true,
    reachable: async () => false,
    heat: async () => { throw new Error("should not run heatfind"); },
    keyword: () => "KEYWORD",
  });
  expect(out).toBe("KEYWORD");
});

test("heatfind throws → degrades to keyword (find can never regress)", async () => {
  const out = await renderFindOrHeat(db, "q", undefined, {
    indexed: () => true,
    reachable: async () => true,
    heat: async () => { throw new Error("embed timeout"); },
    keyword: () => "KEYWORD",
  });
  expect(out).toBe("KEYWORD");
});

test("empty query → keyword usage, never checks the index", async () => {
  const out = await renderFindOrHeat(db, "   ", 3, {
    indexed: () => { throw new Error("should not check index"); },
    keyword: (_d, _q, l) => `USAGE:${l}`,
  });
  expect(out).toBe("USAGE:3");
});

test("indexed() throwing (corrupt/locked lego_vectors) degrades to keyword, never crashes find", async () => {
  const out = await renderFindOrHeat(db, "q", 5, {
    indexed: () => { throw new Error("SQLITE_CORRUPT: lego_vectors"); },
    reachable: async () => { throw new Error("should not probe Ollama"); },
    heat: async () => { throw new Error("should not run heatfind"); },
    keyword: (_d, q, l) => `KEYWORD:${q}:${l}`,
  });
  expect(out).toBe("KEYWORD:q:5"); // the old keyword find never touched lego_vectors → must still work
});
