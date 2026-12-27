// Core types for Engram.
// The event primitive is the entire base layer. Everything downstream is queries over it.

export type SubjectKind =
  | "person"
  | "project"
  | "agent"
  | "thread"
  | "place"
  | "document"
  | string; // open set — ingestors can emit new kinds

export type SubjectRole =
  | "actor" // did the action
  | "participant" // took part
  | "container" // event belongs to it (repo, thread, channel)
  | "mentioned"; // referenced but not present

export interface Subject {
  id: string; // whatever the source calls it — no canonicalization
  kind: SubjectKind;
  role: SubjectRole;
}

export interface Event {
  id?: number; // raw_events.rowid; present when loaded from DB, absent for synthetic events
  active?: boolean; // ingest-time classification: did the user originate or get directly addressed?
  ts: number; // unix seconds
  source: string; // gmail | git | claude | imessage | calendar | ...
  type: string; // source-native verb (email_received, commit_pushed, user_said)
  payload: Record<string, unknown>; // the raw thing, keep everything
  subjects: Subject[]; // who/what this event touches — populated by ingestor only
  references?: string[]; // natural_ids of events this event causally references
}

// The one contract every source implements.
// normalize() converts a raw source record (one fixture, one API response) into events.
// pollSince() is the live mode — pull fresh data from the source since ts.
export interface IngestContext {
  sourcePath?: string; // original file path (preserves back-pointer to raw data)
  userActor?: string;  // subject id for the human actor (default "user")
  /**
   * Claude transcripts only: the uuids on the transcript's live branch (see
   * src/connectors/claude/canonical.ts). When present, normalize skips lines that are not in the
   * set. When absent, every line is read.
   */
  canonicalUuids?: Set<string>;
}
export interface Ingestor {
  id: string;
  normalize(raw: unknown, ctx?: IngestContext): Event[];
  pollSince?(ts: number): Promise<Event[]>;
}

// A lego is the output of grouping + narrating at any grain.
// Parts I-III are deterministic. Parts IV-V come from the narrator.
export interface Lego {
  coord: string; // e.g. D-2026-04-18 for time grains, or kind:id for subject grains
  grain: "atom" | "session" | "day" | "week" | "subject";
  start_ts: number;
  end_ts: number;
  state: "ready" | "live" | "done" | "empty" | "dirty";

  // Deterministic
  stats: Record<string, unknown>;
  subjects: Subject[]; // UNION of child event subjects
  timeline: string; // rendered verb-table

  // LLM output
  content: string; // paragraph
  summary: string; // one line
}

// A known alias for a user — email or display name, with provenance.
export interface UserAlias {
  kind: "email" | "name";
  value: string;                              // "pmarlowe@example.net", "Paul"
  source: "onboarding" | "note" | "derived";  // provenance
  ts: number;                                 // unix seconds when added
  note_id?: string;                           // back-pointer to source note
}

// Privileged identity for the narrator: one canonical primary + zero-or-more tier-2 aliases.
export interface UserIdentity {
  primary: {
    email: string;
    name?: string;
  };
  aliases: UserAlias[];
}

// ---------------------------------------------------------------------------
// Atoms and blocks
// ---------------------------------------------------------------------------

/** A closed atom — output of Stage 1 grouping. Pure data. */
export interface Atom {
  coord: string;                       // 'A-<first_event_id>'
  source: string;
  scope_key: string | null;            // null for atomic sources
  start_ts: number;
  end_ts: number;
  event_ids: number[];                 // chronological by (ts, id)
  voice: 'active' | 'passive';
  state: 'open' | 'closed';        
}

/** Per-source atom detection rule. Drives the centralized detector. */
export type AtomRuleKind = 'atomic' | 'gap';

export interface AtomRule {
  kind: AtomRuleKind;
  scopePath?: string;          // dot-path into event payload, e.g., 'payload.sessionId'
  gapSec?: number;             // close boundary in seconds (strict >)
  freshStartTypes?: string[];  // event types that ALSO close the current atom
  maxEvents?: number;          // close current atom when event count reaches this (forces atomicity on dense sessions)
  /**
   * Dot-path to the per-event "author" field (e.g., 'payload.sender' for gmail).
   * When set, the atom closes whenever the value at this path differs from the
   * previous event's value — so multi-author conversations get split into
   * per-author bursts. This makes each atom a single sliver from one author,
   * rather than a multi-author bundle within a chat-id+time-window.
   */
  sameAuthorField?: string;
}

/** A narrated block — output of Stage 2 (atom narration) or higher grain narrators. */
export type BlockState = 'open' | 'closed' | 'dirty' | 'needs_review';
export type BlockGrain = 'atom' | 'session' | 'day' | 'week';

/** A list of cites. Current output carries them inline, as markers at the start of a sentence. */
export interface BlockSentence {
  text: string;
  cites: string[];
}

export interface Block {
  coord: string;
  grain: BlockGrain;
  source: string | null;        // atom: source; higher: null
  scope_key: string | null;
  start_ts: number;
  end_ts: number;
  state: BlockState;
  voice: 'active' | 'passive';
  event_ids: number[];          // atom: member events; higher: ids of the child blocks
  summary: string;              // 1-line summary, starts with `[#N, ...]` cite prefix
  /**
   * Parsed sentences. Each string starts with an inline cite prefix matching
   * `^\[#\d+(?:,\s*#\d+)*\]\s+`, followed by the sentence text.
   */
  sentences: string[];
  updated_ts: number;
}

/**
 * Atom narrator output, after validation and before the cites are resolved.
 *
 * Every entry in `sentences` starts with an inline cite marker, e.g. `"[#3] Alice ..."` or
 * `"[#3, #5] Alice ..."`. There is no separate `cites` field.
 */
export interface AtomNarrationOutput {
  summary: string;
  sentences: string[];
}
