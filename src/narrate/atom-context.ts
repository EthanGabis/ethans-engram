// Earlier atoms as CONTEXT for a new one:
//   claude    → up to 1 hour back, at most 3 atoms
//   gmail     → up to 24 hours back, at most 3
//   git/cal/agent → none
//
// The model must not cite CONTEXT; the prompt says so.

import type { Database } from "bun:sqlite";
import type { Atom } from "../types";
import { fmtLocalHM } from "../clock";

interface ContextRule {
  lookbackSec: number;
  maxCount: number;
}

const CONTEXT_RULES: Record<string, ContextRule> = {
  claude:   { lookbackSec: 3600,   maxCount: 3 },
  gmail:    { lookbackSec: 86400,  maxCount: 3 },
};

export interface PriorAtomSummary {
  coord: string;
  start_ts: number;
  summary: string;
}

export function lookupAdjacentAtoms(db: Database, atom: Atom): PriorAtomSummary[] {
  if (atom.scope_key === null) return [];
  const rule = CONTEXT_RULES[atom.source];
  if (!rule) return [];

  const fromTs = atom.start_ts - rule.lookbackSec;
  const rows = db.query(`
    SELECT coord, start_ts, summary
      FROM blocks
     WHERE grain = 'atom'
       AND source = ?
       AND scope_key = ?
       AND end_ts < ?
       AND start_ts >= ?
       AND state IN ('closed', 'needs_review')
     ORDER BY start_ts DESC
     LIMIT ?
  `).all(atom.source, atom.scope_key, atom.start_ts, fromTs, rule.maxCount) as Array<{
    coord: string; start_ts: number; summary: string;
  }>;

  return rows.slice().reverse();
}

export function renderContext(priors: PriorAtomSummary[]): string {
  if (priors.length === 0) return "";
  const lines: string[] = [];
  for (const p of priors) {
    const summary = p.summary.length > 200 ? p.summary.slice(0, 197) + "..." : p.summary;
    lines.push(`· ${fmtLocalHM(p.start_ts)} · ${p.coord} · ${summary}`);
  }
  return lines.join("\n");
}
