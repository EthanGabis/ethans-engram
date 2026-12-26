// Canonical-branch computation for Claude Code transcripts.
//
// A transcript JSONL is NOT a flat log — it is a TREE. Every line carries
// `uuid` + `parentUuid`. When the user ESCAPE-EDITS a message, Claude Code
// forks the tree: the edited message attaches to the same parent and the
// pre-edit branch is abandoned IN PLACE (its lines stay in the file forever).
// Reading the file linearly therefore ingests messages that were edited away —
// including messages the user typed and discarded without ever delivering
// (observed: atom A-2026-06-10T00:19:51 narrated "checked if the fix worked",
// a message that never reached the assistant; 380/2313 typed messages across
// 49 sessions were escape-edit casualties).
//
// THE CANONICITY RULE (validated against ground truth — a session whose
// delivered messages were exactly known; 7/7 classified correctly):
//
//   Split the file into COMPACTION SEGMENTS (each compaction starts a new
//   root: a line whose parentUuid is null or absent from the file). Within
//   each segment, the canonical lines are exactly the ANCESTORS OF THE
//   SEGMENT'S LAST LINE. Everything else in the segment is an abandoned
//   branch.
//
// Why this exact rule (two tempting alternatives are WRONG):
//   - "walk back from the file's last line" breaks on compaction — every
//     pre-compact segment becomes unreachable and looks abandoned (measured
//     bogus 54% abandonment).
//   - "at each fork the LAST-written sibling wins" breaks on stray late
//     system/hook lines attached to old parents while the conversation
//     continued through the EARLIER child (measured bogus 74%).
//   The per-segment tail walk-back works because the file is APPEND-ONLY:
//   the last line written in a segment is, by construction, where the
//   conversation actually stood when the segment ended.
//
// Sidechain lines (`isSidechain: true` — subagent conversations) are never
// classified: they live on separate conversation planes (and in current
// Claude Code, in separate files entirely). They are treated as canonical
// so this module never changes their ingest behavior, and they are never
// chosen as a segment tail.

interface ChainLine {
  uuid: string;
  parentUuid: string | null;
  sidechain: boolean;
  idx: number;
}

export interface CanonicalResult {
  /** uuids of lines on the live branch (or sidechain lines, passed through). */
  canonical: Set<string>;
  /** uuids of abandoned-branch lines — edited-away / discarded messages. */
  dead: Set<string>;
}

/** Compute the canonical/dead uuid sets for one transcript's raw JSONL text. */
export function computeCanonicalUuids(raw: string): CanonicalResult {
  const lines: ChainLine[] = [];
  const byUuid = new Map<string, ChainLine>();
  let idx = 0;
  for (const rawLine of raw.split("\n")) {
    if (!rawLine.trim()) continue;
    let j: any;
    try {
      j = JSON.parse(rawLine);
    } catch {
      continue;
    }
    // Only uuid-bearing lines participate in the chain (summary /
    // file-history-snapshot / last-prompt lines carry no uuid).
    if (typeof j?.uuid !== "string" || !j.uuid) continue;
    const line: ChainLine = {
      uuid: j.uuid,
      parentUuid: typeof j.parentUuid === "string" ? j.parentUuid : null,
      sidechain: j.isSidechain === true,
      idx: idx++,
    };
    lines.push(line);
    byUuid.set(line.uuid, line);
  }

  const canonical = new Set<string>();
  const dead = new Set<string>();
  if (lines.length === 0) return { canonical, dead };

  // A root starts a new segment: no parent, or parent not in this file
  // (compaction restart, or a resume whose parent lives elsewhere).
  const isRoot = (l: ChainLine): boolean =>
    l.parentUuid === null || !byUuid.has(l.parentUuid);

  // Segment tails: the last NON-sidechain line before each next root / EOF.
  const tails: ChainLine[] = [];
  let lastMain: ChainLine | null = null;
  for (const l of lines) {
    if (!l.sidechain && isRoot(l)) {
      if (lastMain) tails.push(lastMain);
      lastMain = null;
    }
    if (!l.sidechain) lastMain = l;
  }
  if (lastMain) tails.push(lastMain);

  // Canonical = union of ancestor chains of every segment tail.
  for (const tail of tails) {
    let cur: ChainLine | undefined = tail;
    while (cur) {
      if (canonical.has(cur.uuid)) break; // chain already walked
      canonical.add(cur.uuid);
      cur = cur.parentUuid ? byUuid.get(cur.parentUuid) : undefined;
    }
  }

  for (const l of lines) {
    if (l.sidechain) {
      canonical.add(l.uuid); // pass-through: never classified
      continue;
    }
    if (!canonical.has(l.uuid)) dead.add(l.uuid);
  }
  return { canonical, dead };
}
