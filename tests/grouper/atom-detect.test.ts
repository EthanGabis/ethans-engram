// 29-case test suite for the centralized atom detector.
// Tests: atomic sources, Claude rules, gap-based SMS/Gmail,
//        voice labeling, coord assignment, determinism, and edge cases.

import { describe, it, expect, spyOn } from "bun:test";
import { detectAtoms } from "../../src/grouper/atom";
import type { Event } from "../../src/types";

const BASE = 1_780_000_000; // arbitrary stable base timestamp

// ── Helpers ──────────────────────────────────────────────────────────────────

function gitEvent(id: number, ts: number): Event {
  return { id, ts, source: 'git', type: 'commit_pushed', active: true, payload: {}, subjects: [] };
}

function calEvent(id: number, ts: number): Event {
  return { id, ts, source: 'calendar', type: 'event_scheduled', active: false, payload: {}, subjects: [] };
}

function agentEvent(id: number, ts: number): Event {
  return { id, ts, source: 'agent', type: 'task_run', active: true, payload: {}, subjects: [] };
}

function claudeEvent(
  id: number,
  ts: number,
  type: 'user_said' | 'agent_said',
  sessionId: string,
  active = false,
): Event {
  return { id, ts, source: 'claude', type, active, payload: { sessionId }, subjects: [] };
}

function smsEvent(id: number, ts: number, chatId: string, active = false): Event {
  return { id, ts, source: 'sms', type: 'sms_received', active, payload: { chat_id: chatId }, subjects: [] };
}

function gmailEvent(id: number, ts: number, threadId: string, active = false): Event {
  return { id, ts, source: 'gmail', type: 'email_received', active, payload: { thread_id: threadId }, subjects: [] };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('detectAtoms', () => {

  // ── Atomic sources (1-4) ────────────────────────────────────────────────────

  it('1: git event produces a closed single-event atom', () => {
    const result = detectAtoms([gitEvent(1, BASE)]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      coord: 'A-1',
      source: 'git',
      scope_key: null,
      start_ts: BASE,
      end_ts: BASE,
      event_ids: [1],
      state: 'closed',
    });
  });

  it('2: calendar event produces a closed single-event atom', () => {
    const result = detectAtoms([calEvent(2, BASE)]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      coord: 'A-2',
      source: 'calendar',
      scope_key: null,
      event_ids: [2],
      state: 'closed',
    });
  });

  it('3: agent event produces a closed single-event atom', () => {
    const result = detectAtoms([agentEvent(3, BASE)]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      coord: 'A-3',
      source: 'agent',
      scope_key: null,
      event_ids: [3],
      state: 'closed',
    });
  });

  it('4: mixed atomic and gap sources → separate atoms each', () => {
    const events: Event[] = [
      gitEvent(1, BASE),
      smsEvent(2, BASE + 10, 'chat1'),
      smsEvent(3, BASE + 20, 'chat1'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    const gitAtom = result.find(a => a.source === 'git')!;
    expect(gitAtom.scope_key).toBeNull();
    expect(gitAtom.event_ids).toEqual([1]);
    const smsAtom = result.find(a => a.source === 'sms')!;
    expect(smsAtom.scope_key).toBe('chat1');
    expect(smsAtom.event_ids).toEqual([2, 3]);
  });

  // ── Claude rules (5-9) ──────────────────────────────────────────────────────

  it('5: 1 user_said + 3 agent_said in same session → 1 atom (4 events)', () => {
    const events: Event[] = [
      claudeEvent(1, BASE,      'user_said',  'sess1'),
      claudeEvent(2, BASE + 10, 'agent_said', 'sess1'),
      claudeEvent(3, BASE + 20, 'agent_said', 'sess1'),
      claudeEvent(4, BASE + 30, 'agent_said', 'sess1'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(1);
    expect(result[0]!.event_ids).toEqual([1, 2, 3, 4]);
    expect(result[0]!.source).toBe('claude');
  });

  it('6: 2 user_said in same session within gap → 2 atoms (freshStartType closes first)', () => {
    const events: Event[] = [
      claudeEvent(1, BASE,       'user_said', 'sess1'),
      claudeEvent(2, BASE + 500, 'user_said', 'sess1'), // gap 500s < 900s but user_said is freshStartType
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result[0]!.event_ids).toEqual([1]);
    expect(result[1]!.event_ids).toEqual([2]);
  });

  it('7: 20-min gap between claude events in same session → 2 atoms', () => {
    const events: Event[] = [
      claudeEvent(1, BASE,        'user_said',  'sess1'),
      claudeEvent(2, BASE + 1200, 'agent_said', 'sess1'), // 1200s > 900s
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result[0]!.event_ids).toEqual([1]);
    expect(result[1]!.event_ids).toEqual([2]);
  });

  it('8: two different sessionIds → 2 atoms', () => {
    const events: Event[] = [
      claudeEvent(1, BASE,      'user_said', 'sess1'),
      claudeEvent(2, BASE + 10, 'user_said', 'sess2'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result.find(a => a.scope_key === 'sess1')!.event_ids).toEqual([1]);
    expect(result.find(a => a.scope_key === 'sess2')!.event_ids).toEqual([2]);
  });

  it('9: user_said alone then 20m later another user_said in same session → 2 atoms', () => {
    // Gap (>900) wins before freshStartType check — result is the same either way.
    const events: Event[] = [
      claudeEvent(1, BASE,        'user_said', 'sess1'),
      claudeEvent(2, BASE + 1200, 'user_said', 'sess1'), // gap=1200 > 900
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result[0]!.event_ids).toEqual([1]);
    expect(result[1]!.event_ids).toEqual([2]);
  });

  // ── Gap-based SMS / Gmail (10-17) ──────────────────────────────────────

  it('10: sms events in two different chats → 2 separate atoms', () => {
    const events: Event[] = [
      smsEvent(1, BASE,      'chat1'),
      smsEvent(2, BASE + 10, 'chat2'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result.find(a => a.scope_key === 'chat1')!.event_ids).toEqual([1]);
    expect(result.find(a => a.scope_key === 'chat2')!.event_ids).toEqual([2]);
  });

  it('11: sms events in same chat within gap → 1 atom', () => {
    const events: Event[] = [
      smsEvent(1, BASE,       'chat1'),
      smsEvent(2, BASE + 100, 'chat1'),
      smsEvent(3, BASE + 200, 'chat1'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(1);
    expect(result[0]!.event_ids).toEqual([1, 2, 3]);
  });

  it('12: two chats with interleaved events — gaps tracked independently', () => {
    // chat1: events at BASE, BASE+100, BASE+1000 — max gap = 900s, NOT > 900 → 1 atom
    // chat2: events at BASE, BASE+901 — gap = 901 > 900 → 2 atoms
    const events: Event[] = [
      smsEvent(1, BASE,        'chat1'),
      smsEvent(2, BASE + 100,  'chat1'),
      smsEvent(3, BASE + 1000, 'chat1'), // gap from prev: 900s — stays open (not strictly >)
      smsEvent(4, BASE,        'chat2'),
      smsEvent(5, BASE + 901,  'chat2'), // gap: 901s > 900 → closes chat2 atom
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(3);
    const chat1Atoms = result.filter(a => a.scope_key === 'chat1');
    expect(chat1Atoms).toHaveLength(1);
    expect(chat1Atoms[0]!.event_ids).toEqual([1, 2, 3]);
    const chat2Atoms = result.filter(a => a.scope_key === 'chat2');
    expect(chat2Atoms).toHaveLength(2);
  });

  it('13: gmail events in same thread with gap exceeded → 2 atoms', () => {
    const events: Event[] = [
      gmailEvent(1, BASE,        'thread1'),
      gmailEvent(2, BASE + 1800, 'thread1'), // 1800s > 900s
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    expect(result[0]!.event_ids).toEqual([1]);
    expect(result[1]!.event_ids).toEqual([2]);
  });

  it('14: 16-min gap (960s > 900s) → 2 atoms', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,       'chat1'),
      smsEvent(2, BASE + 960, 'chat1'),
    ]);
    expect(result).toHaveLength(2);
  });

  it('15: 14m59s gap (899s, under threshold) → 1 atom', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,       'chat1'),
      smsEvent(2, BASE + 899, 'chat1'),
    ]);
    expect(result).toHaveLength(1);
  });

  it('16: exactly 15m gap (900s, equal — not strictly greater) → 1 atom', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,       'chat1'),
      smsEvent(2, BASE + 900, 'chat1'),
    ]);
    expect(result).toHaveLength(1);
  });

  it('17: 15m1s gap (901s > 900s) → 2 atoms', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,       'chat1'),
      smsEvent(2, BASE + 901, 'chat1'),
    ]);
    expect(result).toHaveLength(2);
  });

  // ── Voice label (18-20) ─────────────────────────────────────────────────────

  it('18: all active=false → voice is passive', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,      'chat1', false),
      smsEvent(2, BASE + 10, 'chat1', false),
    ]);
    expect(result[0]!.voice).toBe('passive');
  });

  it('19: at least one active=true in gap atom → voice is active', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,      'chat1', false),
      smsEvent(2, BASE + 10, 'chat1', true), // upgrades voice passive → active
    ]);
    expect(result[0]!.voice).toBe('active');
  });

  it('20: all active=true → voice is active', () => {
    const result = detectAtoms([
      smsEvent(1, BASE,      'chat1', true),
      smsEvent(2, BASE + 10, 'chat1', true),
    ]);
    expect(result[0]!.voice).toBe('active');
  });

  // ── Coord (21-23) ───────────────────────────────────────────────────────────

  it('21: coord = A-<first event id in sorted order>', () => {
    // Same ts → sort by id. id=5 precedes id=10, so first_event_id=5.
    const events: Event[] = [
      smsEvent(10, BASE, 'chat1'),
      smsEvent(5,  BASE, 'chat1'),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(1);
    expect(result[0]!.coord).toBe('A-5');
    expect(result[0]!.event_ids).toEqual([5, 10]);
  });

  it('22: distinct coords for distinct atoms in same scope', () => {
    const events: Event[] = [
      smsEvent(1, BASE,       'chat1'),
      smsEvent(3, BASE + 901, 'chat1'), // gap → second atom
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(2);
    const coords = result.map(a => a.coord);
    expect(new Set(coords).size).toBe(2);
    expect(coords).toContain('A-1');
    expect(coords).toContain('A-3');
  });

  it('23: coord is stable across re-runs (same input → same coords)', () => {
    const events: Event[] = [
      smsEvent(7, BASE,       'chat1'),
      smsEvent(9, BASE + 901, 'chat1'),
    ];
    const run1 = detectAtoms(events).map(a => a.coord);
    const run2 = detectAtoms(events).map(a => a.coord);
    expect(run1).toEqual(run2);
  });

  // ── Determinism (24-25) ─────────────────────────────────────────────────────

  it('24: same input → identical output', () => {
    const events: Event[] = [
      claudeEvent(1, BASE,       'user_said', 'sess1'),
      claudeEvent(2, BASE + 500, 'user_said', 'sess1'), // freshStart → 2 claude atoms
      smsEvent(3, BASE + 1000, 'chat1'),
    ];
    const run1 = detectAtoms(events);
    const run2 = detectAtoms(events);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
  });

  it('25: output sorted by (start_ts ASC, coord ASC)', () => {
    // Three atomic git events. Two share start_ts=BASE, one is at BASE+100.
    // String sort of coords: 'A-1' < 'A-2' < 'A-3'.
    const events: Event[] = [
      gitEvent(3, BASE + 100), // latest ts
      gitEvent(2, BASE),
      gitEvent(1, BASE),
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(3);
    expect(result[0]!.coord).toBe('A-1'); // start_ts=BASE, coord='A-1'
    expect(result[1]!.coord).toBe('A-2'); // start_ts=BASE, coord='A-2' > 'A-1'
    expect(result[2]!.coord).toBe('A-3'); // start_ts=BASE+100 (latest)
    expect(result[2]!.start_ts).toBe(BASE + 100);
  });

  // ── Edge cases (26-29) ──────────────────────────────────────────────────────

  it('26: missing scopePath → warns and skips event (produces no atom)', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const events: Event[] = [{
        id: 1,
        ts: BASE,
        source: 'claude',
        type: 'user_said',
        payload: {}, // sessionId absent
        subjects: [],
      }];
      const result = detectAtoms(events);
      expect(result).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('27: events with identical ts in same scope → same atom, end_ts = shared ts', () => {
    const events: Event[] = [
      smsEvent(1, BASE, 'chat1'),
      smsEvent(2, BASE, 'chat1'), // same ts — gap = 0, not > 900
    ];
    const result = detectAtoms(events);
    expect(result).toHaveLength(1);
    expect(result[0]!.event_ids).toEqual([1, 2]);
    expect(result[0]!.start_ts).toBe(BASE);
    expect(result[0]!.end_ts).toBe(BASE);
  });

  it('28: unknown source → throws with informative message', () => {
    const events: Event[] = [{
      id: 1,
      ts: BASE,
      source: 'slack',
      type: 'message',
      payload: {},
      subjects: [],
    }];
    expect(() => detectAtoms(events)).toThrow(/no rule for source 'slack'/);
  });

  it('29: event.id === undefined → throws with informative message', () => {
    const events: Event[] = [{
      ts: BASE,
      source: 'git',
      type: 'commit_pushed',
      payload: {},
      subjects: [],
      // id intentionally absent
    }];
    expect(() => detectAtoms(events)).toThrow(/event missing id/);
  });

});
