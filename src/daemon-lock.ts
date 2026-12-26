// The daemon writes its pid to ~/.engram/daemon.lock and removes the file on exit.
// This is the one place that answers "is a daemon running?".

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function daemonLockPath(): string {
  return process.env.ENGRAM_LOCKFILE ?? join(homedir(), ".engram", "daemon.lock");
}

/** The pid of the live daemon, or null when there is no lock file or its process is gone. */
export function runningDaemonPid(): number | null {
  const path = daemonLockPath();
  if (!existsSync(path)) return null;
  const pid = parseInt(readFileSync(path, "utf8").trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Ask the daemon to exit. Checks the command line first: after a crash, the pid can belong to another program. */
export async function stopDaemon(timeoutMs = 10_000): Promise<{ stopped: boolean; message: string }> {
  const pid = runningDaemonPid();
  if (pid === null) return { stopped: true, message: "daemon is not running" };
  const command = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]).stdout.toString();
  if (!/daemon\.(ts|js)\b/.test(command)) {
    return { stopped: false, message: `pid ${pid} in ${daemonLockPath()} is not an engram daemon; remove the file if no daemon is running` };
  }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await Bun.sleep(100);
    if (runningDaemonPid() !== pid) return { stopped: true, message: `daemon stopped (pid ${pid})` };
  }
  return { stopped: false, message: `daemon (pid ${pid}) did not exit within ${timeoutMs / 1000}s; it may be in the middle of a summary` };
}
