import { describe, it, expect } from "bun:test";
import { buildNarrateUserPrompt, buildNarrateSystemPrompt } from "../../src/narrate/prompt";

const TIMELINE = "09:14   (morning) gmail email_received from=alice";

const VINCE_USER_CTX =
  "# Journal-keeper: **Vince Kaminski**\n\nEmail addresses:\n- j.kaminski@enron.com  (primary)";

describe("buildNarrateUserPrompt USER block", () => {
  it("renders USER block when userContext given", () => {
    const out = buildNarrateUserPrompt({
      grain: "day",
      coord: "D-2026-04-29",
      timeline: TIMELINE,
      userContext: VINCE_USER_CTX,
    });
    expect(out).toContain("USER:\n# Journal-keeper:");
    expect(out).toContain("Vince Kaminski");
    expect(out.indexOf("USER:")).toBeLessThan(out.indexOf("TIMELINE:"));
    expect(out).toContain("PERIOD: day · D-2026-04-29");
  });

  it("omits USER block when userContext absent", () => {
    const out = buildNarrateUserPrompt({
      grain: "day",
      coord: "D-2026-04-29",
      timeline: TIMELINE,
    });
    expect(out).not.toContain("USER:");
    expect(out).toMatch(/PERIOD:.*\n\nTIMELINE:/s);
  });

  it("orders PERIOD → USER → PRIOR → TIMELINE when both given", () => {
    const out = buildNarrateUserPrompt({
      grain: "week",
      coord: "W-2026-17",
      timeline: TIMELINE,
      userContext: VINCE_USER_CTX,
      priorContext: "Last week: nothing happened.",
    });
    const periodIdx = out.indexOf("PERIOD:");
    const userIdx = out.indexOf("USER:");
    const priorIdx = out.indexOf("PRIOR:");
    const timelineIdx = out.indexOf("TIMELINE:");
    expect(periodIdx).toBeLessThan(userIdx);
    expect(userIdx).toBeLessThan(priorIdx);
    expect(priorIdx).toBeLessThan(timelineIdx);
  });

  it("orders PERIOD → USER → TIMELINE when userContext given but no priorContext", () => {
    const out = buildNarrateUserPrompt({
      grain: "session",
      timeline: TIMELINE,
      userContext: VINCE_USER_CTX,
    });
    expect(out).not.toContain("PRIOR:");
    expect(out.indexOf("USER:")).toBeLessThan(out.indexOf("TIMELINE:"));
  });

  it("omits USER block for empty string userContext", () => {
    const out = buildNarrateUserPrompt({
      grain: "day",
      timeline: TIMELINE,
      userContext: "",
    });
    expect(out).not.toContain("USER:");
  });

  it("preserves multi-line userContext verbatim with single trailing blank before next section", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const out = buildNarrateUserPrompt({
      grain: "day",
      timeline: TIMELINE,
      userContext: lines,
    });
    expect(out).toContain(`USER:\n${lines}\n\n`);
    const afterUser = out.slice(out.indexOf(`USER:\n${lines}\n\n`) + `USER:\n${lines}\n\n`.length);
    expect(afterUser.startsWith("TIMELINE:")).toBe(true);
  });
});

describe("buildNarrateSystemPrompt third-person rule", () => {
  it("references USER block and mandates name use, not 'you'", () => {
    const sys = buildNarrateSystemPrompt();
    expect(sys).toContain("USER");
    expect(sys).toContain("by name");
    expect(sys).toMatch(/Never write "you"/);
    expect(sys).not.toContain('Refer to that person as "you"');
    expect(sys).not.toContain("If WHO is given");
  });

  it("prompt covers both CONTENT and SUMMARY output sections", () => {
    const sys = buildNarrateSystemPrompt();
    expect(sys).toContain("CONTENT");
    expect(sys).toContain("SUMMARY");
  });

  it("excludes 'you' and 'I' from voice rules", () => {
    const sys = buildNarrateSystemPrompt();
    expect(sys).toMatch(/"you"/);
    expect(sys).toMatch(/"I"/);
  });
});
