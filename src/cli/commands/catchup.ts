// engram catchup — interactive or non-interactive catchup window planner.
//
// Does NOT spawn the daemon. It prints the command to run so the caller
// (human or agent) can decide when and how to execute it.
//
// Exit codes:
//   0  → success (printed command)
//   2  → bad input (invalid days value)

export interface CatchupOpts {
  /** Days to backfill. If undefined + TTY, prompt interactively. */
  days?: number;
  /** Emit JSON envelope instead of pretty text. */
  json?: boolean;
}

const DEFAULT_DAYS = 30;
const MIN_DAYS = 1;
const MAX_DAYS = 365;

function validateDays(raw: number): string | null {
  if (!Number.isFinite(raw) || Number.isNaN(raw)) {
    return `invalid value — must be a number between ${MIN_DAYS} and ${MAX_DAYS}`;
  }
  if (!Number.isInteger(raw)) {
    return `must be a whole number between ${MIN_DAYS} and ${MAX_DAYS}`;
  }
  if (raw < MIN_DAYS || raw > MAX_DAYS) {
    return `${raw} is out of range — must be between ${MIN_DAYS} and ${MAX_DAYS}`;
  }
  return null;
}

function buildCommand(days: number): string {
  return `engram daemon --catchup ${days}`;
}

function renderPretty(days: number): string {
  const cmd = buildCommand(days);
  return [
    "",
    `✓ Catchup window: ${days} days`,
    "",
    "To start the daemon with catchup, run:",
    `  ${cmd}`,
    "",
    "This will:",
    `  - Pull ${days} days of data from each connected source`,
    "  - Narrate it (a few minutes with the local model)",
    "  - Transition to live polling (every 5 min for new data)",
    "",
  ].join("\n");
}

async function promptDays(showPrompt = true): Promise<number> {
  // Non-TTY (piped/CI/automation) callers don't get a retry loop: a single
  // bad token must fail loudly so a script can't silently inherit the default.
  const isTTY = Boolean(process.stdin.isTTY);

  if (showPrompt) {
    process.stdout.write(
      [
        "",
        "How many days back should engram ingest?",
        "",
        `  Recommended: ${DEFAULT_DAYS} days`,
        `  Range: ${MIN_DAYS}-${MAX_DAYS}`,
        "",
      ].join("\n"),
    );
  }

  while (true) {
    if (showPrompt) {
      process.stdout.write(`Days [${DEFAULT_DAYS}]: `);
    }
    const line = await readLine();
    const trimmed = line.trim();

    // Empty input → use default. Covers three legitimate paths:
    //   - TTY fresh prompt: user pressed Enter to accept default.
    //   - TTY after invalid: user pressed Enter to bail out to default
    //     (backward-compatible escape hatch — without this we'd loop forever).
    //   - Non-TTY fresh prompt: stdin closed with no data.
    // Non-TTY can't reach a "blank after invalid" state because invalid input
    // exits below before re-reading stdin.
    if (trimmed === "") return DEFAULT_DAYS;

    // Strict numeric validation BEFORE parseInt — parseInt would silently
    // truncate "1.5" → 1 and accept "30days" → 30.
    if (!/^\d+$/.test(trimmed)) {
      const err = `invalid value "${trimmed}" — must be a whole number between ${MIN_DAYS} and ${MAX_DAYS}`;
      if (!isTTY) {
        process.stderr.write(
          `engram catchup: ${err}\nrefusing to use default in non-interactive mode\n`,
        );
        process.exit(2);
      }
      if (showPrompt) {
        process.stderr.write(`  Error: ${err}\n`);
      }
      continue;
    }

    const parsed = parseInt(trimmed, 10);
    const err = validateDays(parsed);
    if (err) {
      if (!isTTY) {
        process.stderr.write(
          `engram catchup: ${err}\nrefusing to use default in non-interactive mode\n`,
        );
        process.exit(2);
      }
      if (showPrompt) {
        process.stderr.write(`  Error: ${err}\n`);
      }
      continue;
    }
    return parsed;
  }
}

// Shared stdin buffer so multi-line piped input works across retry loops.
let _stdinBuf = "";
let _stdinEof = false;
let _stdinListening = false;

function ensureStdinListening(): void {
  if (_stdinListening) return;
  _stdinListening = true;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    _stdinBuf += chunk;
  });
  process.stdin.on("end", () => {
    _stdinEof = true;
  });
  process.stdin.resume();
}

function readLine(): Promise<string> {
  ensureStdinListening();
  return new Promise((resolve) => {
    function tryRead() {
      const nl = _stdinBuf.indexOf("\n");
      if (nl !== -1) {
        const line = _stdinBuf.slice(0, nl);
        _stdinBuf = _stdinBuf.slice(nl + 1);
        resolve(line);
        return;
      }
      if (_stdinEof) {
        // Return whatever is left (possibly empty).
        const line = _stdinBuf;
        _stdinBuf = "";
        resolve(line);
        return;
      }
      // Not enough data yet — wait.
      process.stdin.once("data", tryRead);
      process.stdin.once("end", tryRead);
    }
    tryRead();
  });
}

export async function runCatchup(opts: CatchupOpts = {}): Promise<void> {
  const isTTY = Boolean(process.stdin.isTTY);
  const jsonMode = Boolean(opts.json);

  let days: number;

  if (opts.days !== undefined) {
    // --days flag was explicitly provided — validate and use it directly.
    const err = validateDays(opts.days);
    if (err) {
      if (jsonMode) {
        process.stdout.write(
          JSON.stringify({ ok: false, error: err }, null, 2) + "\n",
        );
      } else {
        process.stderr.write(`engram catchup: ${err}\n`);
      }
      process.exit(2);
    }
    days = opts.days;
  } else if (!jsonMode) {
    // No --days flag: read from stdin (showing prompt only when TTY).
    // When stdin is a plain pipe (test, script) we still read the line so
    // agents can pre-answer the prompt. If stdin closes immediately (EOF with
    // no data) we fall back to the default.
    days = await promptDays(isTTY);
  } else {
    // JSON mode, no --days → use default (agent-safe, no prompt).
    days = DEFAULT_DAYS;
  }

  const command = buildCommand(days);

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify({ ok: true, data: { days, command } }, null, 2) + "\n",
    );
  } else {
    process.stdout.write(renderPretty(days));
  }
  process.exit(0);
}
