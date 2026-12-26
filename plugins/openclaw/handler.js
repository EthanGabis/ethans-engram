// plugins/openclaw/handler.js
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export default async function handler(event) {
  const run = promisify(execFile);
  // agent:bootstrap event — verified via Phase 0 pre-flight.
  // OpenClaw dispatches on type+action as separate fields.
  if (event.type !== "agent" || event.action !== "bootstrap") return;

  // Skill doc — the agent's protocol for using engram
  try {
    const { stdout } = await run("engram", ["skill"], { timeout: 3000 });
    if (stdout.trim()) {
      event.context.bootstrapFiles.push({
        name: "BOOTSTRAP.md",
        path: "(engram-hook)",
        content: stdout,
        missing: false,
      });
    }
  } catch (err) {
    process.stderr?.write?.(`engram hook: skill unavailable: ${err}\n`);
  }

  // Snapshot — dynamic briefing
  try {
    const { stdout } = await run("engram", ["snapshot"], { timeout: 5000 });
    if (stdout.trim()) {
      event.context.bootstrapFiles.push({
        name: "MEMORY.md",
        path: "(engram-hook)",
        content: stdout,
        missing: false,
      });
    }
  } catch (err) {
    process.stderr?.write?.(`engram hook: snapshot unavailable: ${err}\n`);
  }
}
