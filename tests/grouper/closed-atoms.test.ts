import { describe, it, expect } from "bun:test";
import { closedAtoms } from "../../src/grouper/atom";
import { ATOM_RULES } from "../../src/grouper/atom-rules";
import type { Event } from "../../src/types";

const BASE_TS = Math.floor(Date.UTC(2026, 4, 22, 10, 0, 0) / 1000); // 2026-05-22 10:00 UTC

function claudeEvent(id: number, ts: number, type: "user_said" | "agent_said" = "user_said"): Event {
  return { id, ts, source: "claude", type, active: true, payload: { sessionId: "s1", text: "x" }, subjects: [] };
}
function gitEvent(id: number, ts: number): Event {
  return { id, ts, source: "git", type: "commit_pushed", active: true, payload: { repo: "r" }, subjects: [] };
}

describe("closedAtoms", () => {
  it("returns empty for empty input", () => {
    expect(closedAtoms([], BASE_TS)).toEqual([]);
  });

  it("does NOT return a gap-kind atom while inside its gap window", () => {
    const evs = [claudeEvent(1, BASE_TS), claudeEvent(2, BASE_TS + 60)];
    expect(closedAtoms(evs, BASE_TS + 60 + 100)).toHaveLength(0);
  });

  it("returns a gap-kind atom once now > end_ts + gapSec", () => {
    // event 2 is agent_said — does NOT trigger freshStartTypes split, so both
    // events collapse into one atom (A-1). The atom is not returned until
    // now > end_ts + gapSec.
    const evs = [claudeEvent(1, BASE_TS), claudeEvent(2, BASE_TS + 60, "agent_said")];
    const gap = ATOM_RULES["claude"]!.gapSec!;
    const atoms = closedAtoms(evs, BASE_TS + 60 + gap + 1);
    expect(atoms).toHaveLength(1);
    expect(atoms[0]!.coord).toBe("A-1");
    expect(atoms[0]!.state).toBe("closed");
  });

  it("returns atomic-kind atoms immediately (no gap wait)", () => {
    const atoms = closedAtoms([gitEvent(7, BASE_TS)], BASE_TS);
    expect(atoms).toHaveLength(1);
    expect(atoms[0]!.coord).toBe("A-7");
  });

  it("emits multiple atoms in chronological order", () => {
    const evs = [claudeEvent(1, BASE_TS), gitEvent(2, BASE_TS + 100), gitEvent(3, BASE_TS + 200)];
    const atoms = closedAtoms(evs, BASE_TS + 200 + 1000);
    const coords = atoms.map(a => a.coord);
    expect(coords).toEqual(["A-1", "A-2", "A-3"]);
  });
});
