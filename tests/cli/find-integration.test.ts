import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { handleFind } from "../../src/cli/commands/find";

const KAMINSKI_DB = `${process.env.HOME}/.engram-bench/dbs/kaminski-v.db`;

const HAS_DB = existsSync(KAMINSKI_DB);

describe.if(HAS_DB)("handleFind integration (kaminski-v live db)", () => {
  it("retrieves real raptor-related emails with full body inline", () => {
    const db = new Database(KAMINSKI_DB, { readonly: true });
    try {
      const r = handleFind(db, { query: "raptor", top: 5, scope: "raw" });
      expect(r.data.ok).toBe(true);
      expect(r.data.total_hits).toBeGreaterThan(0);

      const seen = new Set<string>();
      for (const h of r.data.hits as any[]) {
        expect(h.short_id).toMatch(/^e[0-9a-z]+$/);
        expect(seen.has(h.short_id)).toBe(false);
        seen.add(h.short_id);

        const p = h.payload ?? {};
        const snippet = String(p.snippet ?? p.body ?? p.text ?? "");
        expect(snippet.length).toBeGreaterThanOrEqual(100);

        expect(typeof h.kind).toBe("string");
        expect(h.kind.length).toBeGreaterThan(0);
      }
    } finally {
      db.close();
    }
  });

  it("0 hits returns ok:true with empty array (no throw)", () => {
    const db = new Database(KAMINSKI_DB, { readonly: true });
    try {
      const r = handleFind(db, { query: "zzqqxxw9991", top: 5, scope: "raw" });
      expect(r.data.ok).toBe(true);
      expect(r.data.total_hits).toBe(0);
      expect(r.data.hits).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("multi-word query is auto-ORed and returns hits (not 0)", () => {
    const db = new Database(KAMINSKI_DB, { readonly: true });
    try {
      const r = handleFind(db, { query: "raptor hedge", top: 3, scope: "raw" });
      expect(r.data.ok).toBe(true);
      expect(r.data.total_hits).toBeGreaterThan(0);
      expect(r.data.query).toBe("raptor OR hedge");
    } finally {
      db.close();
    }
  });
});

describe.if(!HAS_DB)("handleFind integration (skipped — no live DB)", () => {
  it("skipped", () => {
    // kaminski-v.db not present at $HOME/.engram-bench/dbs/kaminski-v.db
    expect(true).toBe(true);
  });
});
