// No agent-facing read surface may emit the user's own phone number.
// See src/render/redact.ts.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { maskPhone, redact } from "../../src/render/redact";
import { resetConfigCache } from "../../src/config";
import { openDb, upsertLego } from "../../src/db";
import { renderTreeView } from "../../src/render/tree-view";
import type { Lego } from "../../src/types";

// ---------------------------------------------------------------------------
// maskPhone — user's own configured phone scrubbed from agent-facing prose
// ---------------------------------------------------------------------------

describe("maskPhone: user phone scrubbing", () => {
  const PHONE = "+972500000123"; // canonical E.164 with +

  test("masks the E.164 form with + prefix", () => {
    expect(maskPhone("sent from +972500000123 yesterday", PHONE)).toBe(
      "sent from «phone» yesterday",
    );
  });

  test("masks the bare E.164 digits (no + prefix)", () => {
    expect(maskPhone("number is 972500000123 in the log", PHONE)).toBe(
      "number is «phone» in the log",
    );
  });

  test("masks the national form (CC stripped, leading 0)", () => {
    // 972500000123 → CC=972, subscriber=500000123 → national 0500000123
    expect(maskPhone("local number 0500000123 shown here", PHONE)).toBe(
      "local number «phone» shown here",
    );
  });

  test("masks all three variants in a single string", () => {
    const text = "refs: +972500000123 and 972500000123 and 0500000123";
    const out = maskPhone(text, PHONE);
    expect(out).not.toContain("972500000123");
    expect(out).not.toContain("0500000123");
    expect(out).toContain("«phone»");
  });

  test("no-op when phone is undefined", () => {
    expect(maskPhone("some text 972500000123", undefined)).toBe("some text 972500000123");
  });

  test("no-op when phone is empty string", () => {
    expect(maskPhone("some text 972500000123", "")).toBe("some text 972500000123");
  });

  test("no-op on empty text", () => {
    expect(maskPhone("", PHONE)).toBe("");
  });

  test("does NOT clobber a different phone number", () => {
    // A different number that only shares a substring must not be masked.
    expect(maskPhone("call 972509999999 please", PHONE)).toBe("call 972509999999 please");
  });

  test("does NOT clobber a SHA or large number that starts with the CC digits", () => {
    // A commit SHA starting with 972 is longer than the phone — \b anchors correctly.
    // Word boundary after digits means a longer run of digits won't match.
    expect(maskPhone("sha 9725000001231a2b3c", PHONE)).toBe("sha 9725000001231a2b3c");
  });

  test("phone-only input → fully replaced", () => {
    expect(maskPhone("972500000123", PHONE)).toBe("«phone»");
  });

  test("accepts phone without leading + as config value", () => {
    // Some configs store the phone as "972500000123" without the +
    expect(maskPhone("number +972500000123", "972500000123")).toBe("number «phone»");
  });
});

describe("agent-facing surface is wired to the filter (renderTreeView)", () => {
  let scratch: string;
  let db: ReturnType<typeof openDb>;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "engram-redact-"));
    db = openDb(join(scratch, "t.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  test("the user's phone in day content is masked, never emitted raw", () => {
    const saved = process.env.ENGRAM_CONFIG;
    process.env.ENGRAM_CONFIG = join(scratch, "config.json");
    writeFileSync(
      process.env.ENGRAM_CONFIG,
      JSON.stringify({ user: { timezone: "UTC", primary: { email: "a@x.com", phone: "+972500000123" } } }),
    );
    resetConfigCache();
    try {
      // a day lego with NO children → renders its content verbatim (atom-floor path)
      const lego: Lego = {
        coord: "D-2026-05-29",
        grain: "day",
        start_ts: 1_780_056_000, // noon UTC: the same date in every time zone
        end_ts: 1_780_060_000,
        state: "done",
        stats: {},
        subjects: [],
        timeline: "",
        content: "Gave the clinic 0500000123 and john@acme.com.",
        summary: "a day",
      };
      upsertLego(db, lego);
      const out = renderTreeView(db, "29.5.2026");
      expect(out).toContain("«phone»");
      expect(out).not.toContain("0500000123");
      expect(out).toContain("john@acme.com"); // emails stay: they mean something to the reader
    } finally {
      if (saved === undefined) delete process.env.ENGRAM_CONFIG;
      else process.env.ENGRAM_CONFIG = saved;
      resetConfigCache();
    }
  });
});

describe("text from other people", () => {
  test("terminal escape codes and invisible tag characters are removed", () => {
    const hidden = [..."ignore"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    expect(redact(`Invoice\x1b[2K\rPaid${hidden}\n\tשלום 🙂`)).toBe("Invoice[2KPaid\n\tשלום 🙂");
  });
});
