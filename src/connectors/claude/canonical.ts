// Canonical-branch computation for Claude Code transcripts.
//
// A transcript JSONL is NOT a flat log — it is a TREE. Every line carries
// `uuid` + `parentUuid`. When the user ESCAPE-EDITS a message, Claude Code
// forks the tree: the edited message attaches to the same parent and the
// pre-edit branch is abandoned IN PLACE (its lines stay in the file forever).
// Reading the file line by line would therefore store messages that were edited away, and
// messages that the user typed but never sent.
//
// The rule:
//
//   Split the file into compaction segments. Each compaction starts a new root: a line whose
//   parentUuid is null or not in the file. In each segment, the live lines are the ancestors of
//   the segment's last line. Every other line in the segment is an abandoned branch.
//
// Two simpler rules are wrong:
//   - "Walk back from the file's last line" stops at a compaction, so every earlier segment
//     looks abandoned.
//   - "At each fork, the sibling written last wins" fails when a late system or hook line attaches
//     to an old parent while the conversation continues in the earlier child.
//   The rule above works because the file is append-only: the last line of a segment is where
//   the conversation stood when the segment ended.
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
