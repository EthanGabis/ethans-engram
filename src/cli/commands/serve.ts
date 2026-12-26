// engram serve — local HTTP transport over the same handlers the CLI uses.
// Exposes the verb registry as REST routes for a browser UI.
//
// Routes:
//   GET  /api/verbs           list all verbs (introspection)
//   GET  /api/<verb>?...      run a read verb with query-string args
//   POST /api/<verb>          run a verb with JSON body args (the only way to write)
//   GET  /events              SSE — heartbeat + (future) daemon events
//   GET  /                    served from `webDir` (web/dist) if built; else dev banner
//
// Output discipline: all responses are JSON envelopes — { ok, data, meta? } or
// { ok:false, error:{ code, message } }. Same shape as the CLI's JSON_MODE.
//
// Session id is `w_<8-hex>` so deriveReciprocity can tell web reads apart from
// agent (m_/s_) sessions. We don't auto-log agent_read for web hits — those
// are user-initiated UI views, not agent reads.

import { openDb, defaultDbPath } from "../../db";
import { VERB_REGISTRY } from "../../verbs/registry";
import type { ServerContext } from "../../verbs/registry";
import { HandlerError } from "../../verbs/handlers";
import { handleWebuiApi } from "../../render/webui-api";
import { ensureNotesTable } from "../../db/notes";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import { isLoopbackHost, isTrustedRequest } from "./serve-guard";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4747;

export interface ServeOptions {
  host?: string;
  port?: number;
  webDir?: string;
}

function jsonOk(data: unknown, meta?: Record<string, unknown>): Response {
  const body: Record<string, unknown> = { ok: true, data };
  if (meta) body.meta = meta;
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function jsonErr(code: string, message: string, status = 400): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// /api/today → "today". Strip the engram_ prefix so URLs read clean.
const ROUTES = new Map(
  VERB_REGISTRY.map((v) => [v.name.replace(/^engram_/, ""), v]),
);

// URL params arrive as strings; try JSON.parse to recover numbers/bools/arrays
// (?refs=["e85"]). Falling back to the raw string handles bare ids like
// `coord=D-2026-04-28` that aren't valid JSON.
function parseQueryArgs(url: URL): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of url.searchParams.entries()) {
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function envelopeFromHandler(r: {
  data?: unknown;
  meta?: Record<string, unknown>;
  workspace?: unknown;
  _result?: unknown;
}): Response {
  if (r.data !== undefined) return jsonOk(r.data, r.meta);
  if (r._result !== undefined) return jsonOk(r._result, r.meta);
  if (r.workspace !== undefined) return jsonOk(r.workspace, r.meta);
  return jsonOk(null, r.meta);
}

// The page shows private text: no other site may put it in a frame.
const SECURITY_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function startServer(opts: ServeOptions & { db: Database }) {
  const { db } = opts;
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  if (!isLoopbackHost(host)) {
    throw new Error(`refusing to listen on ${host}: engram serve has no login, so everyone on the network could read your memory. Use 127.0.0.1 and an SSH tunnel.`);
  }
  // default the static dir to the Engram Monitor web GUI (engram-monitor/) until web/dist exists
  const webDir = resolve(opts.webDir ?? join(import.meta.dir, "../../../engram-monitor"));

  ensureNotesTable(db);   // so read-only renderTreeView (notesAt) works even on a DB with no notes yet
  const sessionId = `w_${randomUUID().slice(0, 8)}`;
  const ctx: ServerContext = { db, sessionId };

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if ((path.startsWith("/api/") || path === "/events") && !isTrustedRequest(req)) {
      return jsonErr("FORBIDDEN", "cross-origin requests are not allowed", 403);
    }

    if (path === "/api/verbs") {
      return jsonOk(
        VERB_REGISTRY.map((v) => ({
          name: v.name.replace(/^engram_/, ""),
          description: v.description,
          readOnly: v.annotations.readOnlyHint ?? false,
        })),
      );
    }

    // webui (read-only fractal GUI) endpoints — intercept BEFORE the generic verb router
    {
      const w = handleWebuiApi(db, url);
      if (w) return w;
    }

    if (path.startsWith("/api/")) {
      const verbName = path.slice("/api/".length);
      const verb = ROUTES.get(verbName);
      if (!verb) return jsonErr("UNKNOWN_VERB", `no verb: ${verbName}`, 404);

      // A link in an email can open any GET address, so GET must never write.
      const isJsonPost =
        req.method === "POST" && /^application\/json\b/i.test(req.headers.get("content-type") ?? "");
      if (!verb.annotations.readOnlyHint && !isJsonPost) {
        return jsonErr("METHOD_NOT_ALLOWED", `${verbName} writes: send a POST with Content-Type: application/json`, 405);
      }

      let args: Record<string, unknown> = {};
      if (req.method === "POST") {
        try {
          args = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonErr("BAD_JSON", "invalid JSON body");
        }
      } else {
        args = parseQueryArgs(url);
      }
      const parsed = verb.inputSchema.safeParse(args);
      if (!parsed.success) {
        return jsonErr("BAD_ARGS", parsed.error.message);
      }
      try {
        const result = verb.handler(ctx, parsed.data as Record<string, unknown>);
        return envelopeFromHandler(result as {
          data?: unknown;
          meta?: Record<string, unknown>;
          workspace?: unknown;
          _result?: unknown;
        });
      } catch (e) {
        if (e instanceof HandlerError) {
          return jsonErr(e.code, e.message, e.exitCode === 2 ? 500 : 400);
        }
        const msg = e instanceof Error ? e.message : String(e);
        return jsonErr("INTERNAL", msg, 500);
      }
    }

    if (path === "/events") {
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          const send = (event: string, data: unknown) => {
            try {
              controller.enqueue(
                enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              /* client disconnected */
            }
          };
          send("hello", { sessionId });
          const iv = setInterval(() => {
            send("heartbeat", { ts: Math.floor(Date.now() / 1000) });
          }, 5000);
          (controller as unknown as { _iv: ReturnType<typeof setInterval> })._iv = iv;
        },
        cancel() {
          const iv = (this as unknown as { _iv?: ReturnType<typeof setInterval> })._iv;
          if (iv) clearInterval(iv);
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // Static — serve web/dist if present; SPA fallback to index.html
    if (webDir && existsSync(webDir)) {
      const rel = path === "/" ? "/brain.html" : path;   // the product = the brain you dive into
      // Prevent path traversal: reject any normalized path that escapes webDir.
      const resolved = normalize(join(webDir, rel));
      if (resolved.startsWith(webDir + sep) && existsSync(resolved)) {
        return new Response(Bun.file(resolved));
      }
      const idx = join(webDir, "index.html");
      if (existsSync(idx)) return new Response(Bun.file(idx));
    }

    return new Response(devBanner({ host, port, sessionId }), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(req) {
      const res = await handle(req);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.headers.set(name, value);
      return res;
    },
    error(err) {
      return new Response(`engram serve error: ${err.message}`, { status: 500 });
    },
  });

  return { server, sessionId, host };
}

export async function runServe(opts: ServeOptions = {}): Promise<void> {
  const db = openDb(defaultDbPath());
  const { server, sessionId, host } = startServer({ ...opts, db });
  process.stderr.write(`engram serve · http://${host}:${server.port} · session ${sessionId}\n`);

  const shutdown = (signal: string) => {
    process.stderr.write(`engram serve: ${signal}, closing\n`);
    try { server.stop(); } catch { /* server already stopped */ }
    try { db.close(); } catch { /* db already closed */ }
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await new Promise<void>(() => { /* never resolves; signal handlers exit */ });
}

function devBanner(info: { host: string; port: number; sessionId: string }): string {
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<title>engram serve</title>
<style>
body { background: #fbfaf7; color: #1a1428; font: 16px/1.6 "Helvetica Neue", system-ui, sans-serif; max-width: 640px; margin: 80px auto; padding: 0 24px; }
h1 { font-style: italic; font-weight: 500; letter-spacing: -0.01em; }
code { background: rgba(26,20,40,0.06); padding: 2px 8px; border-radius: 6px; font: 13px ui-monospace, Menlo, monospace; }
hr { border: 0; border-top: 1px solid rgba(26,20,40,0.10); margin: 24px 0; }
.dim { color: rgba(26,20,40,0.55); }
ul { padding-left: 20px; } li { margin-bottom: 6px; }
</style></head><body>
<h1>engram serve</h1>
<p class="dim">Backend listening on <code>http://${info.host}:${info.port}</code> · session <code>${info.sessionId}</code></p>
<hr>
<p>The web UI hasn't been built yet. Endpoints available now:</p>
<ul>
  <li>Any verb — <code>/api/&lt;verb&gt;</code> — try <a href="/api/stats"><code>/api/stats</code></a> or <a href="/api/snapshot?mode=json"><code>/api/snapshot?mode=json</code></a></li>
  <li>List all verbs — <a href="/api/verbs"><code>/api/verbs</code></a></li>
  <li>Live events — <code>/events</code> (SSE)</li>
</ul>
<p class="dim">Once <code>web/dist</code> exists, this page is replaced by the app.</p>
</body></html>`;
}
