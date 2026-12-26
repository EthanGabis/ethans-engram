// Tests for src/narrate/atom-render.ts — source-aware ITEMS rendering.
// Pin ENGRAM_TZ=UTC before importing clock so daypart math is deterministic.

process.env.ENGRAM_TZ = "UTC";

import { describe, expect, test, beforeAll } from "bun:test";
import { _resetTZForTest } from "../../src/clock";
import { renderAtomItems, type AtomRenderContext } from "../../src/narrate/atom-render";
import type { Event, UserIdentity } from "../../src/types";

beforeAll(() => {
  // Force the clock module to re-read ENGRAM_TZ now that we've set it.
  _resetTZForTest();
});

const USER: UserIdentity = {
  primary: { email: "ethan@example.com", name: "Ethan Gabis" },
  aliases: [],
};

// 2026-05-17T10:00:00Z — UTC hour 10, daypart "morning".
const BASE_TS = Math.floor(Date.UTC(2026, 4, 17, 10, 0, 0) / 1000);

function ev(partial: Partial<Event> & Pick<Event, "source" | "type">): Event {
  return {
    ts: BASE_TS,
    payload: {},
    subjects: [],
    ...partial,
  };
}

// Strip the leading "#N HH:MM (daypart) — " prefix; returns the tail
// (the source-specific actor + content portion). Asserts the prefix shape.
// Decision 4.18 (renew-system-locks.md): bracket-free v1.2 — the `#N` marker
// leads the line and the time is between the marker and an em-dash separator.
function tail(line: string, n: number): string {
  const re = new RegExp(`^#${n} \\d{2}:\\d{2} \\((early morning|morning|afternoon|evening|night)\\) — `);
  const m = line.match(re);
  if (!m) throw new Error(`line did not match prefix regex: ${JSON.stringify(line)}`);
  return line.slice(m[0].length);
}

const CTX: AtomRenderContext = { user: USER };

describe("renderAtomItems — Claude", () => {
  test("user_said → '<jk> said: \"<text>\"'", () => {
    const out = renderAtomItems(
      [ev({ source: "claude", type: "user_said", payload: { text: "hello world" } })],
      CTX,
    );
    // LOCKED 1 (Task 2.4): with ctx.user set, the literal "User" actor label
    // resolves to the journal-keeper's display name (here "Ethan Gabis").
    expect(tail(out, 1)).toBe(`[user] Ethan Gabis said: "hello world"`);
  });

  test("user_said starting '! ' → executed shell command, bang stripped", () => {
    // Claude Code's `! <cmd>` prefix = the user RAN this in their terminal.
    // Framed explicitly so the narrator can't confuse it with a command the
    // agent merely SUGGESTED inside a reply (bug: A-2026-06-08T15:21:23
    // credited the user with the agent's proposed compound command).
    const out = renderAtomItems(
      [ev({ source: "claude", type: "user_said", payload: { text: "! bun tmp-probe.ts --fast" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`Ethan Gabis ran the shell command: "bun tmp-probe.ts --fast"`);
  });

  test("mid-text exclamation is NOT treated as a shell command", () => {
    const out = renderAtomItems(
      [ev({ source: "claude", type: "user_said", payload: { text: "wow! that worked" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`[user] Ethan Gabis said: "wow! that worked"`);
  });

  test("agent_said with model claude-opus-4-6 → '(opus-4-6) replied: \"<text>\"'", () => {
    const out = renderAtomItems(
      [
        ev({ source: "claude", type: "agent_said", payload: { model: "claude-opus-4-6", text: "thinking..." } }),
        ev({ source: "claude", type: "agent_said", payload: { model: "claude-opus-4-6", text: "again" } }),
      ],
      CTX,
    );
    // Model actor uses parens (not brackets) so session/day/week
    // narrators don't conflate it with the `[A-15808]` coord-cite pattern in
    // the parent grain's rendered items. See atom-render.ts:112 + commit
    // history for the cite-leakage fix that motivated the paren convention.
    const line2 = out.split("\n")[1]!;
    expect(tail(line2, 2)).toBe(`[assistant] (opus-4-6) replied: "again"`);
  });
});

describe("renderAtomItems — Gmail", () => {
  test("email_received → '<sender> emailed about \"<subject>\": \"<snippet>\"'", () => {
    const out = renderAtomItems(
      [ev({
        source: "gmail",
        type: "email_received",
        payload: {
          sender: "vince@aol.com",
          subject: "Lunch Friday?",
          snippet: "Want to grab lunch on Friday at noon",
        },
      })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`[email RECEIVED from vince@aol.com] vince@aol.com emailed about "Lunch Friday?": "Want to grab lunch on Friday at noon"`);
  });

  test("email_sent → '<jk> emailed <to> about \"<subject>\": \"<snippet>\"'", () => {
    const out = renderAtomItems(
      [ev({
        source: "gmail",
        type: "email_sent",
        payload: {
          to: ["alex@example.com"],
          subject: "PR review",
          snippet: "Pushed the rebased branch",
        },
      })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`[email SENT by Ethan Gabis to alex@example.com] Ethan Gabis emailed alex@example.com about "PR review": "Pushed the rebased branch"`);
  });
});

describe("renderAtomItems — Git / Calendar", () => {
  test("commit_pushed → 'git commit by <Author>: \"<message>\"'", () => {
    const out = renderAtomItems(
      [ev({
        source: "git",
        type: "commit_pushed",
        payload: { author_name: "Ethan Gabis", message: "fix(narrate): cite resolver" },
      })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`git commit by Ethan Gabis: "fix(narrate): cite resolver"`);
  });

  test("event_scheduled → passive 'A calendar event titled … was scheduled' (O1)", () => {
    // O1 (adf2242, 2026-06-06): the verbless `Calendar event "X"` let the model
    // invent "attended"; the render is now explicitly passive-scheduled. This
    // assertion went stale when O1 landed — updated 2026-06-10.
    const out = renderAtomItems(
      [ev({
        source: "calendar",
        type: "event_scheduled",
        payload: { title: "1:1 with Vince" },
      })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`A calendar event titled "1:1 with Vince" was scheduled`);
  });
});

describe("renderAtomItems — Agent", () => {
  test("note_observation → '(Engram observation) \"<text>\"'", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "note_observation", payload: { text: "saw a pattern" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram observation) "saw a pattern"`);
  });

  test("note_decision → '(Engram decision) \"<text>\"'", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "note_decision", payload: { text: "use option C" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram decision) "use option C"`);
  });

  test("note_report → '(Engram report) \"<text>\"'", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "note_report", payload: { text: "21/21 pass" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram report) "21/21 pass"`);
  });

  test("agent_read → '(Engram read) \"<text>\"'", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "agent_read", payload: { text: "read the plan" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram read) "read the plan"`);
  });

  test("unknown note_* type surfaces the suffix", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "note_future_unknown", payload: { text: "what is this" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram future_unknown) "what is this"`);
  });

  test("fully unknown agent type → catch-all '(Engram event)'", () => {
    const out = renderAtomItems(
      [ev({ source: "agent", type: "mystery_event", payload: { text: "ignored" } })],
      CTX,
    );
    expect(tail(out, 1)).toBe(`(Engram event)`);
  });
});

describe("renderAtomItems — orchestrator behavior", () => {
  test("mixed-source events produce numbered lines in input order", () => {
    const out = renderAtomItems(
      [
        ev({ source: "claude",   type: "user_said",     payload: { text: "morning" } }),
        ev({ source: "claude",   type: "agent_said",    payload: { text: "hi" } }),
        ev({ source: "git",      type: "commit_pushed", payload: { author_name: "Ethan", message: "init" } }),
      ],
      CTX,
    );
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]!.startsWith("#1 ")).toBe(true);
    expect(lines[1]!.startsWith("#2 ")).toBe(true);
    expect(lines[2]!.startsWith("#3 ")).toBe(true);
    expect(tail(lines[0]!, 1)).toBe(`[user] Ethan Gabis said: "morning"`);
    expect(tail(lines[2]!, 3)).toBe(`git commit by Ethan: "init"`);
  });

  test("daypart resolution: 02:30 → early morning, 14:30 → afternoon, 23:00 → night", () => {
    const tsEarly = Math.floor(Date.UTC(2026, 4, 17, 2, 30, 0) / 1000);
    const tsAfter = Math.floor(Date.UTC(2026, 4, 17, 14, 30, 0) / 1000);
    const tsNight = Math.floor(Date.UTC(2026, 4, 17, 23, 0, 0) / 1000);

    const out = renderAtomItems(
      [
        ev({ ts: tsEarly, source: "claude", type: "user_said", payload: { text: "a" } }),
        ev({ ts: tsAfter, source: "claude", type: "user_said", payload: { text: "b" } }),
        ev({ ts: tsNight, source: "claude", type: "user_said", payload: { text: "c" } }),
      ],
      CTX,
    );
    const lines = out.split("\n");
    expect(lines[0]).toContain("(early morning)");
    expect(lines[1]).toContain("(afternoon)");
    expect(lines[2]).toContain("(night)");
  });

  test("quote escaping: embedded \" rendered as \\\"", () => {
    const out = renderAtomItems(
      [ev({ source: "claude", type: "user_said", payload: { text: `she said "hi" loudly` } })],
      CTX,
    );
    // After clean(), internal " becomes \", and the outer quotes stay literal.
    expect(tail(out, 1)).toBe(`[user] Ethan Gabis said: "she said \\"hi\\" loudly"`);
  });

  test("a 5000-char message is kept in full (the cap applies to the whole atom)", () => {
    const longBody = "a".repeat(5000);
    const out = renderAtomItems(
      [ev({ source: "claude", type: "user_said", payload: { text: longBody } })],
      CTX,
    );
    // Pull the body out of the rendered line — it's the substring between
    // the first ': "' and the trailing '"'.
    const t = tail(out, 1);
    const m = t.match(/said: "(.*)"$/);
    expect(m).not.toBeNull();
    const body = m![1]!;
    expect(body).toBe(longBody);
  });

  test("unknown source throws", () => {
    expect(() =>
      renderAtomItems(
        [ev({ source: "linear", type: "issue_created", payload: { title: "x" } })],
        CTX,
      ),
    ).toThrow(/no renderer for source 'linear'/);
  });
});
