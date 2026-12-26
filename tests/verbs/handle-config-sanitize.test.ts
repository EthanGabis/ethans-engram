// Tests for handleConfig display sanitization and sanitizeConfigForDisplay.
// No DB access, no prod config — all tests operate on in-memory fixtures.

import { describe, it, expect } from "bun:test";
import { sanitizeConfigForDisplay } from "../../src/verbs/handlers";

// Helper: build a minimal config fixture with optional sensitive fields.
function buildConfig(opts: {
  ical_url?: string;
  phone?: string;
  email?: string;
  withFilterRules?: boolean;
  withFilterDismissed?: boolean;
  withMeta?: boolean;
}): Record<string, unknown> {
  return {
    user: {
      timezone: "Asia/Jerusalem",
      primary: {
        email: opts.email ?? "test@example.com",
        ...(opts.phone !== undefined ? { phone: opts.phone } : {}),
      },
    },
    model: "qwen3:8b",
    sources: {
      claude: { path: "/home/.claude/projects", connected: true },
      calendar: {
        connected: true,
        ...(opts.ical_url !== undefined ? { ical_url: opts.ical_url } : {}),
      },
    },
    ...(opts.withFilterRules
      ? { filter_rules: [{ source: "gmail", match: { kind: "sender_email", value: "x@y.com" }, added_ts: 1 }] }
      : {}),
    ...(opts.withFilterDismissed
      ? { filter_dismissed: [{ source: "gmail", conversation_key: "abc", dismissed_ts: 1 }] }
      : {}),
    ...(opts.withMeta ? { meta: { connected_migration_v1: 12345 } } : {}),
  };
}

describe("sanitizeConfigForDisplay", () => {
  it("masks sources.calendar.ical_url when present", () => {
    const cfg = buildConfig({ ical_url: "https://calendar.google.com/secret-url" });
    const out = sanitizeConfigForDisplay(cfg);
    const sources = out.sources as Record<string, unknown>;
    const cal = sources.calendar as Record<string, unknown>;
    expect(cal.ical_url).toBe("set ✓");
  });

  it("leaves sources.calendar intact when ical_url absent", () => {
    const cfg = buildConfig({});
    const out = sanitizeConfigForDisplay(cfg);
    const sources = out.sources as Record<string, unknown>;
    const cal = sources.calendar as Record<string, unknown>;
    expect(cal.ical_url).toBeUndefined();
    // connected flag should survive
    expect(cal.connected).toBe(true);
  });

  it("masks user.primary.phone when present", () => {
    const cfg = buildConfig({ phone: "+972501234567" });
    const out = sanitizeConfigForDisplay(cfg);
    const user = out.user as Record<string, unknown>;
    const primary = user.primary as Record<string, unknown>;
    expect(primary.phone).toBe("set ✓");
  });

  it("leaves user.primary.phone absent when not set", () => {
    const cfg = buildConfig({});
    const out = sanitizeConfigForDisplay(cfg);
    const user = out.user as Record<string, unknown>;
    const primary = user.primary as Record<string, unknown>;
    expect(primary.phone).toBeUndefined();
  });

  it("keeps user.primary.email verbatim", () => {
    const cfg = buildConfig({ email: "ethan@example.com" });
    const out = sanitizeConfigForDisplay(cfg);
    const user = out.user as Record<string, unknown>;
    const primary = user.primary as Record<string, unknown>;
    expect(primary.email).toBe("ethan@example.com");
  });

  it("omits filter_rules from output", () => {
    const cfg = buildConfig({ withFilterRules: true });
    expect((cfg as Record<string, unknown>).filter_rules).toBeDefined(); // sanity
    const out = sanitizeConfigForDisplay(cfg);
    expect(out.filter_rules).toBeUndefined();
  });

  it("omits filter_dismissed from output", () => {
    const cfg = buildConfig({ withFilterDismissed: true });
    const out = sanitizeConfigForDisplay(cfg);
    expect(out.filter_dismissed).toBeUndefined();
  });

  it("omits meta from output", () => {
    const cfg = buildConfig({ withMeta: true });
    const out = sanitizeConfigForDisplay(cfg);
    expect(out.meta).toBeUndefined();
  });

  it("does not mutate the original config object", () => {
    const cfg = buildConfig({ ical_url: "secret-url", phone: "+1111111111" });
    const original = JSON.parse(JSON.stringify(cfg));
    sanitizeConfigForDisplay(cfg);
    // The input should be untouched
    expect(cfg).toEqual(original);
  });

  it("handles config with no calendar source", () => {
    const cfg = buildConfig({});
    // Replace calendar with an empty object to test graceful handling
    (cfg.sources as Record<string, unknown>).calendar = {};
    const out = sanitizeConfigForDisplay(cfg);
    const sources = out.sources as Record<string, unknown>;
    const cal = sources.calendar as Record<string, unknown>;
    expect(cal.ical_url).toBeUndefined();
  });

  it("handles config with no user.primary", () => {
    const cfg = buildConfig({});
    (cfg.user as Record<string, unknown>).primary = undefined;
    const out = sanitizeConfigForDisplay(cfg);
    const user = out.user as Record<string, unknown>;
    // Should not throw; primary stays undefined/absent
    expect(user.primary).toBeUndefined();
  });

  it("all sensitive fields masked / absent in a fully-populated config", () => {
    const cfg = buildConfig({
      ical_url: "https://secret-calendar-url.ics",
      phone: "+972501234567",
      email: "ethan@example.com",
      withFilterRules: true,
      withFilterDismissed: true,
      withMeta: true,
    });
    const out = sanitizeConfigForDisplay(cfg);

    // Secrets masked
    const sources = out.sources as Record<string, unknown>;
    const cal = sources.calendar as Record<string, unknown>;
    expect(cal.ical_url).toBe("set ✓");

    const user = out.user as Record<string, unknown>;
    const primary = user.primary as Record<string, unknown>;
    expect(primary.phone).toBe("set ✓");

    // Email kept
    expect(primary.email).toBe("ethan@example.com");

    // Omitted
    expect(out.filter_rules).toBeUndefined();
    expect(out.filter_dismissed).toBeUndefined();
    expect(out.meta).toBeUndefined();
  });
});
