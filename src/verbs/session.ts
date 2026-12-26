// Per-process session id for the CLI.
//
// CLI: derived from the parent shell PID. Because the install.sh wrapper
// uses `exec` to replace bash with Bun, process.ppid is the user's shell
// PID — stable across multiple `engram` invocations from the same terminal.
// Different terminals → different shell PIDs → different session_ids.
//
// Degenerate case: if ppid equals own pid (orphaned process, malformed
// wrapper), we fall back to ENGRAM_SHELL_PID env override or a tty-derived
// id so we never collide with a real shell.

export function getCliSessionId(): string {
  const ppid = process.ppid;
  if (!ppid || ppid === process.pid) {
    return process.env.ENGRAM_SHELL_PID
      ? `p_${process.env.ENGRAM_SHELL_PID}`
      : `p_tty_${process.env.TTY ?? "unknown"}_${process.pid}`;
  }
  return `p_${ppid}`;
}
