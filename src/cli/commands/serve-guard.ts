// Request guard for `engram serve`. The server is on loopback, but every website the
// user visits can still send requests to loopback. Three checks keep the memory private:
//   - Host must be a loopback name (blocks DNS rebinding)
//   - Origin, when present, must be this server (blocks cross-origin fetches)
//   - Sec-Fetch-Site must be same-origin or a direct visit (blocks <img>/<form>/link CSRF,
//     which sends no Origin on GET)
// CLI clients such as curl send neither browser header and pass.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host) || host === "::1";
}

export function isTrustedRequest(req: Request): boolean {
  const host = req.headers.get("host");
  if (!host) return false;
  const hostname = host.replace(/:\d+$/, "");
  if (!LOOPBACK.has(hostname)) return false;

  const origin = req.headers.get("origin");
  if (origin !== null && origin !== `http://${host}`) return false;

  const site = req.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || site === "none";
}
