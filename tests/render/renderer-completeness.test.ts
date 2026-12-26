import { test, expect } from "bun:test";
import { renderTimeline } from "../../src/render/timeline";
import { SOURCE_NAMES } from "../../src/connectors/types";
import type { Event } from "../../src/types";

test("every SourceName has a registered renderer (no defaultRenderer fallback)", () => {
  for (const source of SOURCE_NAMES) {
    const event: Event = {
      ts: 0,
      source,
      type: "test",
      payload: {},
      subjects: [],
    };
    expect(() => renderTimeline([event])).not.toThrow();
  }
});

test("unknown source throws a clear error", () => {
  const event: Event = {
    ts: 0,
    source: "nonexistent-source-xyz",
    type: "test",
    payload: {},
    subjects: [],
  };
  expect(() => renderTimeline([event])).toThrow(/no renderer registered/i);
});
