// Static file server for the replay demo: `bun run demo`, then open the printed URL.
// The page makes no model calls and needs no database.
import { join, normalize } from "node:path";

const root = import.meta.dir;
const port = Number(process.env.PORT ?? 4600);

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = normalize(decodeURIComponent(new URL(req.url).pathname));
    const file = Bun.file(join(root, path === "/" ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});

console.log(`Engram demo: http://localhost:${server.port}`);
