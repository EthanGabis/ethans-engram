import { describe, expect, it } from "bun:test";
import { isTrustedRequest } from "../../src/cli/commands/serve-guard";

const HOST = "127.0.0.1:4747";
const trusted = (headers: Record<string, string>) =>
  isTrustedRequest(new Request(`http://${HOST}/api/stats`, { headers }));

describe("isTrustedRequest", () => {
  it("accepts the server's own page and command-line clients", () => {
    expect(trusted({ host: HOST })).toBe(true);
    expect(trusted({ host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin" })).toBe(true);
    expect(trusted({ host: "localhost:4747", "sec-fetch-site": "none" })).toBe(true);
  });

  it("rejects a fetch from another website", () => {
    expect(trusted({ host: HOST, origin: "https://evil.example" })).toBe(false);
  });

  it("rejects a cross-site image or link, which sends no Origin", () => {
    expect(trusted({ host: HOST, "sec-fetch-site": "cross-site" })).toBe(false);
  });

  it("rejects another local server on a different port", () => {
    expect(trusted({ host: HOST, origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-site" })).toBe(false);
  });

  it("rejects a rebound DNS name that points to loopback", () => {
    expect(trusted({ host: "evil.example:4747" })).toBe(false);
  });
});
