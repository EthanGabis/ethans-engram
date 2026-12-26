import { describe, it, expect } from "bun:test";
import { openDb, setState, getState, clearState } from "../../src/db";

describe("clearState", () => {
  it("deletes a system_state row so getState returns undefined", () => {
    const db = openDb(":memory:");
    setState(db, "k", "v");
    expect(getState(db, "k")).toBe("v");
    clearState(db, "k");
    expect(getState(db, "k")).toBeUndefined();
    // idempotent — clearing a missing key is a no-op, not an error
    clearState(db, "k");
    expect(getState(db, "k")).toBeUndefined();
    db.close();
  });
});
