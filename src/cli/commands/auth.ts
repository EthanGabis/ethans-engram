import { createInterface } from "node:readline/promises";

// Re-exported for src/cli/index.ts and the tests.
export { runAuthGmail } from "../../connectors/gmail/auth";
export type { GmailCreds, AuthOpts } from "../../connectors/gmail/auth";

export { runAuthCalendar } from "../../connectors/calendar/auth";
export type { CalendarCreds, CalendarAuthOpts } from "../../connectors/calendar/auth";

export async function prompt(question: string, defaultVal?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim() || (defaultVal ?? "");
  } finally {
    rl.close();
  }
}

/**
 * Read a line of input from stdin without echoing characters to the terminal.
 *
 * In TTY mode: enables raw stdin, swallows printable characters into an
 * internal buffer, handles backspace silently, treats Ctrl+C as a clean
 * cancel (exit 130), and resolves on Enter.
 *
 * In non-TTY mode (piped/automated): falls back to a normal line-based read
 * via readline so that scripted/test invocations still work.
 */
export async function readPasswordHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    // Non-TTY (CI, piped, test harness): line-based read with no echo
    // suppression — there's no terminal to suppress on anyway.
    return prompt(question);
  }

  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise<string>((resolve) => {
    let buf = "";
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
    };
    const onData = (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\x03") {
          // Ctrl+C — abort cleanly with conventional 130 exit code.
          cleanup();
          process.stdout.write("\n");
          process.stderr.write("cancelled\n");
          process.exit(130);
        }
        if (ch === "\x7f" || ch === "\b") {
          if (buf.length > 0) buf = buf.slice(0, -1);
          continue;
        }
        if (ch < " ") continue; // ignore other control chars
        buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}
