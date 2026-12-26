import { describe, it, expect } from "bun:test";
import { ATOM_RULES, readScopePath } from "../../src/grouper/atom-rules";

describe("ATOM_RULES", () => {
  it("claude: gap kind, gapSec=900, freshStartTypes includes user_said", () => {
    expect(ATOM_RULES.claude!.kind).toBe('gap');
    expect(ATOM_RULES.claude!.gapSec).toBe(900);
    expect(ATOM_RULES.claude!.freshStartTypes).toContain('user_said');
  });

  it("git: atomic kind, no scopePath, no gapSec", () => {
    expect(ATOM_RULES.git!.kind).toBe('atomic');
    expect(ATOM_RULES.git!.scopePath).toBeUndefined();
    expect(ATOM_RULES.git!.gapSec).toBeUndefined();
  });

  it("sms: scopePath is payload.chat_id", () => {
    expect(ATOM_RULES.sms!.scopePath).toBe('payload.chat_id');
  });

  it("every source matches Stage 1 PRD canonical table", () => {
    // gap sources
    for (const src of ['claude', 'gmail']) {
      expect(ATOM_RULES[src]!.kind).toBe('gap');
    }
    // atomic sources
    for (const src of ['git', 'calendar', 'agent']) {
      expect(ATOM_RULES[src]!.kind).toBe('atomic');
    }
  });
});

describe("readScopePath", () => {
  it("resolves a valid nested path", () => {
    expect(readScopePath({ payload: { sessionId: 'abc' } }, 'payload.sessionId')).toBe('abc');
  });

  it("returns undefined when segment is missing", () => {
    expect(readScopePath({ payload: {} }, 'payload.sessionId')).toBeUndefined();
  });

  it("returns undefined when value is non-string", () => {
    expect(readScopePath({ payload: { sessionId: 42 } }, 'payload.sessionId')).toBeUndefined();
  });
});
