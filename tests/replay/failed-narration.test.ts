// A narrator that returns ok:false (for example because the reply could not be parsed) must not
// replace a stored text. The lego stays dirty, so the next run tries again.

import { describe, it, expect } from "bun:test";
import { openDb, upsertLego, getLego, insertEvent } from "../../src/db";
import { replay, runCascade, type NarrateFn } from "../../src/replay/service";
import { dayCoord, dayCoordToTsRange } from "../../src/grouper/day";
import { weekCoord } from "../../src/grouper/week";
import type { Event } from "../../src/types";

const NOON = Date.UTC(2026, 3, 14, 12, 0, 0) / 1000;
const quiet = () => {};

function failing(calls: string[]): NarrateFn {
  return async (req) => {
    calls.push(req.coord);
    return { summary: "", content: "", ok: false, raw: "not json", elapsedMs: 1 };
  };
}

function seedDirty(db: ReturnType<typeof openDb>, grain: "session" | "day" | "week", coord: string, start: number, end: number) {
  upsertLego(db, {
    coord, grain, start_ts: start, end_ts: end, state: "dirty",
    stats: {}, subjects: [], timeline: "", content: `old ${grain} text`, summary: `old ${grain} summary`,
  });
}

describe("a failed narration", () => {
  it.each(["session", "day", "week"] as const)("dirtyOnly: keeps the text of a %s and leaves it dirty", async (grain) => {
    const db = openDb(":memory:");
    seedDirty(db, grain, "X-1", NOON, NOON + 3600);

    const result = await replay(db, { until: NOON + 7200, events: [], dirtyOnly: true, narrate: failing([]), log: quiet });

    expect(getLego(db, "X-1")).toMatchObject({ state: "dirty", content: `old ${grain} text`, summary: `old ${grain} summary` });
    expect(result.sessions_narrated + result.days_narrated + result.weeks_narrated).toBe(0);
    expect(result.dirty_backlog_remaining).toBe(1);
  });

  it("runCascade stops instead of trying forever", async () => {
    const db = openDb(":memory:");
    seedDirty(db, "day", "X-1", NOON, NOON + 3600);
    const calls: string[] = [];
    await runCascade(db, failing(calls), { log: quiet });
    expect(calls.length).toBeLessThan(3);
    expect(getLego(db, "X-1")!.state).toBe("dirty");
  });

  it("full replay: keeps the texts of the day and the week, and does not retry on every step", async () => {
    const db = openDb(":memory:");
    const day = dayCoord(NOON);
    const range = dayCoordToTsRange(day)!;
    const week = weekCoord(NOON);
    seedDirty(db, "day", day, range.start, range.end);
    seedDirty(db, "week", week, range.start, range.end);
    const event: Event = {
      ts: NOON + 5 * 86400, source: "git", type: "commit_pushed",
      payload: { sha: "abc", repo: "r", message: "later commit" }, subjects: [],
    };
    insertEvent(db, event);
    const calls: string[] = [];

    const result = await replay(db, { until: event.ts, events: [event], fromDb: true, narrate: failing(calls), log: quiet });

    expect(getLego(db, day)).toMatchObject({ state: "dirty", content: "old day text" });
    expect(getLego(db, week)).toMatchObject({ state: "dirty", content: "old week text" });
    expect(result.days_narrated).toBe(0);
    expect(calls.filter((c) => c === day).length).toBeLessThanOrEqual(2);
  });
});
