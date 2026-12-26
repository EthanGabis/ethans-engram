// Prior-context lookup. Deterministic, no LLM.
//
// Returns a flat, time-ordered window of unique prior legos that share at
// least one subject with the current period. Newest first. Each lego appears
// exactly once, annotated with every subject it matched on. Most-recent entries
// get a content preview; older ones collapse to summary only.
//
// Mirrors mic-pulse's distance compressor: the closer-in-time, the richer
// the detail. Farther back, we only keep the navigation line.

import type { Subject } from "../types";
import { fmtAgo } from "../clock";

export interface PriorEntry {
  coord: string;
  grain: "atom" | "session" | "day" | "week" | "subject";
  summary: string;
  content: string;
  start_ts: number;
  end_ts: number;
  subjects: Subject[];
}

export interface PriorMatch {
  entry: PriorEntry;
  matchedSubjects: string[]; // deduped subjectKey list — why this prior was pulled
  withContent: boolean; // tier-1 gets content preview; others summary-only
}

export interface PriorContextOptions {
  maxTotal?: number; // overall cap on returned priors (default 6)
  maxWithContent?: number; // newest N get content preview (default 2)
  maxTotalChars?: number; // soft render-size cap (default 2500)
  contentPreviewChars?: number; // preview length for tier-1 entries (default 260)
}

export class PriorContextIndex {
  private byCoord = new Map<string, PriorEntry>();
  private bySubject = new Map<string, Set<string>>(); // subjectKey -> Set<coord>

  add(entry: PriorEntry): void {
    if (this.byCoord.has(entry.coord)) return;
    this.byCoord.set(entry.coord, entry);

    const seenKeys = new Set<string>();
    for (const s of entry.subjects) {
      const key = subjectKey(s);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (!this.bySubject.has(key)) this.bySubject.set(key, new Set());
      this.bySubject.get(key)!.add(entry.coord);
    }
  }

  /** Count of legos each subject touches. Sorted descending by count. */
  subjectFrequency(): Array<{ key: string; count: number }> {
    return [...this.bySubject.entries()]
      .map(([key, coords]) => ({ key, count: coords.size }))
      .sort((a, b) => b.count - a.count);
  }

  /** All entries of a given grain. Ordered by end_ts ascending. */
  entriesByGrain(grain: PriorEntry["grain"]): PriorEntry[] {
    return [...this.byCoord.values()]
      .filter((e) => e.grain === grain)
      .sort((a, b) => a.end_ts - b.end_ts);
  }

  /**
   * Return all legos associated with a subject. `grainPreference="session"`
   * filters to session-grain entries. `"any"` returns everything.
   * Newest first by end_ts.
   */
  entriesForSubject(
    key: string,
    opts: { grainPreference?: "session" | "any" } = {},
  ): PriorEntry[] {
    const coords = this.bySubject.get(key);
    if (!coords) return [];
    const all = [...coords]
      .map((c) => this.byCoord.get(c))
      .filter((e): e is PriorEntry => !!e);

    const pref = opts.grainPreference ?? "session";
    let result: PriorEntry[];
    if (pref === "session") {
      result = all.filter((e) => e.grain === "session");
    } else {
      result = all;
    }
    return result.sort((a, b) => b.end_ts - a.end_ts);
  }

  /**
   * Return up to maxTotal unique priors (by coord) whose subjects overlap any
   * of the given subjects and that closed before beforeTs. Ordered newest first.
   * Each match includes every subject it matched on, so the caller can show
   * one entry with multiple "subjects: a, b, c" labels — never the same lego
   * rendered multiple times.
   */
  lookup(
    subjects: Subject[],
    beforeTs: number,
    opts: PriorContextOptions = {},
  ): PriorMatch[] {
    const maxTotal = opts.maxTotal ?? 6;
    const maxWithContent = opts.maxWithContent ?? 2;
    const maxTotalChars = opts.maxTotalChars ?? 2500;
    const contentPreviewChars = opts.contentPreviewChars ?? 260;

    const queryKeys = new Set<string>();
    for (const s of subjects) queryKeys.add(subjectKey(s));

    // collect coord -> Set<matchedSubjectKey>
    const hits = new Map<string, Set<string>>();
    for (const key of queryKeys) {
      const coords = this.bySubject.get(key);
      if (!coords) continue;
      for (const coord of coords) {
        if (!hits.has(coord)) hits.set(coord, new Set());
        hits.get(coord)!.add(key);
      }
    }

    // materialize + filter by end_ts < beforeTs
    const candidates: Array<{ entry: PriorEntry; matched: Set<string> }> = [];
    for (const [coord, matched] of hits) {
      const entry = this.byCoord.get(coord);
      if (!entry) continue;
      if (entry.end_ts >= beforeTs) continue;
      candidates.push({ entry, matched });
    }

    // newest first, take up to maxTotal
    candidates.sort((a, b) => b.entry.end_ts - a.entry.end_ts);
    const taken = candidates.slice(0, maxTotal);

    // assign tiers + budget
    const out: PriorMatch[] = [];
    let totalChars = 0;
    for (let i = 0; i < taken.length; i++) {
      const { entry, matched } = taken[i]!;
      const withContent = i < maxWithContent;
      const cost = withContent
        ? entry.summary.length + contentPreviewChars + 80
        : entry.summary.length + 50;
      if (totalChars + cost > maxTotalChars && out.length > 0) break;
      totalChars += cost;
      out.push({
        entry,
        matchedSubjects: [...matched].sort(),
        withContent,
      });
    }
    return out;
  }
}

export function subjectKey(s: Subject): string {
  return `${s.kind}:${s.id}`;
}

function trimContent(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const slice = clean.slice(0, max);
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
  );
  if (sentenceEnd > max * 0.55) return slice.slice(0, sentenceEnd + 1);
  return slice + "…";
}

// Strip child grain's own cite prefix from each line of summary/content so
// the parent narrator doesn't see (and copy) child cite tokens from the
// CONTEXT block. Same pattern as engramRenderer in src/render/timeline.ts;
// kept here so context rendering doesn't depend on the render layer. /gm
// because multi-line atom/tick content has a cite at the start of every
// sentence line — single-anchor strip would only catch the first.
// [a-z0-9]+ covers both renew-style short-ids (#ec6t) and engram-native
// positional digits (#1, #2).
const STRIP_CITE_PREFIX = /^#[a-z0-9]+(?:,\s*#[a-z0-9]+)*\s+/gm;
function stripCites(text: string): string {
  return text.replace(STRIP_CITE_PREFIX, "");
}

/**
 * Render priors as a flat, time-delta-ordered block for the narrator prompt.
 * Each prior is labeled by how long ago it ended ("3h ago", "2d ago") relative
 * to the current period's start. No absolute timestamps reach the LLM.
 */
export function renderPriorContext(
  matches: PriorMatch[],
  beforeTs: number,
  opts: { contentPreviewChars?: number } = {},
): string {
  if (matches.length === 0) return "";
  const previewChars = opts.contentPreviewChars ?? 260;
  const lines: string[] = [];
  for (const m of matches) {
    const ago = fmtAgo(m.entry.end_ts, beforeTs);
    // Strip child cite prefixes BEFORE rendering. Without this, the parent
    // narrator sees `#ecfw, #ecfx Ethan sent...` in CONTEXT and copies
    // those tokens into its own narration as if they were positional cites,
    // which then fail cite-format validation. The system prompt instructs
    // "never cite CONTEXT" but visual cite tokens in the text override that
    // instruction in practice — strip them at the source instead.
    lines.push(`· ${ago} · ${stripCites(m.entry.summary)}`);
    lines.push(`  subjects: ${m.matchedSubjects.join(", ")}`);
    if (m.withContent && m.entry.content.trim()) {
      // Strip BEFORE trimContent — trimContent collapses newlines, so per-
      // line cite anchors (^...gm) only match the first cite after collapse.
      lines.push(`  > ${trimContent(stripCites(m.entry.content), previewChars)}`);
    }
  }
  return lines.join("\n");
}

/** Compute the union of subjects across a set of events (dedup by kind:id). */
export function unionSubjects(events: Array<{ subjects: Subject[] }>): Subject[] {
  const seen = new Map<string, Subject>();
  for (const e of events) {
    for (const s of e.subjects) {
      const k = subjectKey(s);
      if (!seen.has(k)) seen.set(k, s);
    }
  }
  return [...seen.values()];
}
