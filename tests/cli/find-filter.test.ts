import { expect, test } from "bun:test";
import { parseFindArgs } from "../../src/cli/commands/find";

// parseFindArgs greedily peels trailing options (limit | window | `in <filter>`) from the post-verb tokens,
// stopping at the first real query word. Tokens mirror what parseCmd in rhelm-eval produces (a quoted query = one
// token). isWindow is injected; this crude stand-in recognizes the date/range tokens used below.
const isWin = (t: string) => /^(W\.)?\d{1,2}\.\d{1,4}/.test(t) || t.includes("..");
const pf = (toks: string[]) => parseFindArgs(toks, isWin);

test("in <source> → source filter, query preserved", () => {
  const r = pf(["regret postpone evening discussion", "in", "mail"]);
  expect(r.filter).toEqual({ source: "gmail" });
  expect(r.query).toBe("regret postpone evening discussion");
});

test("notes / chat / messages map to their engram sources", () => {
  expect(pf(["x", "in", "notes"]).filter).toEqual({ source: "note" });
  expect(pf(["x", "in", "chat"]).filter).toEqual({ source: "claude" });
  expect(pf(["x", "in", "messages"]).filter).toEqual({ source: "claude" });
});

test("atoms / days → grain filter (multi-word unquoted query preserved)", () => {
  const a = pf(["chair", "lumbar", "in", "atoms"]);
  expect(a.filter).toEqual({ grain: "atom" });
  expect(a.query).toBe("chair lumbar");
  expect(pf(["x", "in", "days"]).filter).toEqual({ grain: "day" });
});

test("filter + trailing limit (either order both resolve)", () => {
  const r = pf(["meal plan", "in", "mail", "5"]);
  expect(r.filter).toEqual({ source: "gmail" });
  expect(r.limit).toBe(5);
  expect(r.query).toBe("meal plan");
});

test("window BEFORE the filter resolves both (greedy, order-independent)", () => {
  const r = pf(["budget", "1.2024", "in", "notes"]);
  expect(r.filter).toEqual({ source: "note" });
  expect(r.windowTok).toBe("1.2024");
  expect(r.query).toBe("budget");
});

test("window AFTER the filter also resolves both", () => {
  const r = pf(["apology", "in", "mail", "5.2026"]);
  expect(r.filter).toEqual({ source: "gmail" });
  expect(r.windowTok).toBe("5.2026");
  expect(r.query).toBe("apology");
});

test("a MID-query 'in <filterword>' is NOT stripped (the bug the greedy/trailing parse fixes)", () => {
  const r = pf(["emails", "I", "sent", "in", "chat", "yesterday"]); // "in chat" is mid-sentence
  expect(r.filter).toEqual({}); // not treated as a filter — query words follow it
  expect(r.query).toBe("emails I sent in chat yesterday");
});

test("an unknown word after a TRAILING 'in' is not a filter", () => {
  const r = pf(["what", "happened", "in", "paris"]);
  expect(r.filter).toEqual({});
  expect(r.query).toBe("what happened in paris");
});

test("no options → whole thing is the query", () => {
  expect(pf(["voice cloning"]).query).toBe("voice cloning");
  expect(pf(["voice cloning"]).filter).toEqual({});
});

test("never strips to an empty query — 'in mail' with no preceding query word is left alone", () => {
  const r = pf(["in", "mail"]);
  expect(r.filter).toEqual({});
  expect(r.query).toBe("in mail");
});
