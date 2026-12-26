import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/db/index";
import {
  upsertBlock,
  getBlock,
  getBlocksByGrain,
  getBlocksByState,
  deleteBlock,
} from "../../src/db/blocks";
import type { Block } from "../../src/types";

const BASE_TS = 1745000000;

function makeBlock(overrides: Partial<Block> = {}): Block {
  return {
    coord: "atom:claude:1",
    grain: "atom",
    source: "claude",
    scope_key: "sess-abc",
    start_ts: BASE_TS,
    end_ts: BASE_TS + 60,
    state: "closed",
    voice: "active",
    event_ids: [1, 2, 3],
    summary: "#1 Test summary",
    sentences: ["#e1 Hello world"],
    updated_ts: BASE_TS + 60,
    ...overrides,
  };
}

describe("blocks CRUD helpers", () => {
  it("1. upsertBlock + getBlock round-trip preserves all fields", () => {
    const db = openDb(":memory:");
    const block = makeBlock();
    upsertBlock(db, block);
    const got = getBlock(db, block.coord);
    expect(got).toBeTruthy();
    expect(got!.coord).toBe(block.coord);
    expect(got!.grain).toBe(block.grain);
    expect(got!.source).toBe(block.source);
    expect(got!.scope_key).toBe(block.scope_key);
    expect(got!.start_ts).toBe(block.start_ts);
    expect(got!.end_ts).toBe(block.end_ts);
    expect(got!.state).toBe(block.state);
    expect(got!.voice).toBe(block.voice);
    expect(got!.event_ids).toEqual(block.event_ids);
    expect(got!.summary).toBe(block.summary);
    expect(got!.sentences).toEqual(block.sentences);
  });

  it("2. upsertBlock twice with same coord updates, no duplicate row", () => {
    const db = openDb(":memory:");
    const block = makeBlock({ summary: "first" });
    upsertBlock(db, block);
    upsertBlock(db, { ...block, summary: "second" });

    const count = (db.query(`SELECT COUNT(*) AS n FROM blocks WHERE coord = ?`).get(block.coord) as { n: number }).n;
    expect(count).toBe(1);

    const got = getBlock(db, block.coord);
    expect(got!.summary).toBe("second");
  });

  it("3. getBlocksByGrain('atom') returns only atoms", () => {
    const db = openDb(":memory:");
    upsertBlock(db, makeBlock({ coord: "atom:claude:1", grain: "atom" }));
    upsertBlock(db, makeBlock({ coord: "session:1", grain: "session" }));
    upsertBlock(db, makeBlock({ coord: "atom:claude:2", grain: "atom", start_ts: BASE_TS + 10 }));

    const atoms = getBlocksByGrain(db, "atom");
    expect(atoms.length).toBe(2);
    expect(atoms.every((b) => b.grain === "atom")).toBe(true);
  });

  it("4. getBlocksByState('needs_review') returns only review-needed blocks", () => {
    const db = openDb(":memory:");
    upsertBlock(db, makeBlock({ coord: "b1", state: "needs_review" }));
    upsertBlock(db, makeBlock({ coord: "b2", state: "closed" }));
    upsertBlock(db, makeBlock({ coord: "b3", state: "needs_review", start_ts: BASE_TS + 5 }));

    const review = getBlocksByState(db, "needs_review");
    expect(review.length).toBe(2);
    expect(review.every((b) => b.state === "needs_review")).toBe(true);
  });

  it("5. deleteBlock removes the row and the FTS entry", () => {
    const db = openDb(":memory:");
    const block = makeBlock({ coord: "atom:del:1" });
    upsertBlock(db, block);

    // Confirm FTS row exists.
    const ftsRow = db.query(`SELECT coord FROM blocks_fts WHERE coord = ?`).get(block.coord) as { coord: string } | null;
    expect(ftsRow?.coord).toBe(block.coord);

    deleteBlock(db, block.coord);

    const gone = getBlock(db, block.coord);
    expect(gone).toBeUndefined();

    const ftsGone = db.query(`SELECT coord FROM blocks_fts WHERE coord = ?`).get(block.coord) as { coord: string } | null;
    expect(ftsGone).toBeNull();
  });

  it("6. event_ids: [21662, 21663] round-trips as JSON array", () => {
    const db = openDb(":memory:");
    const block = makeBlock({ coord: "atom:ids:1", event_ids: [21662, 21663] });
    upsertBlock(db, block);
    const got = getBlock(db, block.coord);
    expect(got!.event_ids).toEqual([21662, 21663]);
  });

  it("7. sentences: ['[e1] x'] round-trips as string[]", () => {
    const db = openDb(":memory:");
    const sentences = ["[e1] x"];
    const block = makeBlock({ coord: "atom:sent:1", sentences });
    upsertBlock(db, block);
    const got = getBlock(db, block.coord);
    expect(got!.sentences).toEqual(sentences);
  });

  it("8. state in {open, closed, dirty, needs_review} all accepted", () => {
    const db = openDb(":memory:");
    const states = ["open", "closed", "dirty", "needs_review"] as const;
    for (const state of states) {
      const coord = `atom:state:${state}`;
      upsertBlock(db, makeBlock({ coord, state }));
      const got = getBlock(db, coord);
      expect(got!.state).toBe(state);
    }
  });
});
