import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  addFilterRules,
  type FilterRule,
} from "../../config";
import type { ScanReport, SenderRow } from "../../connectors/gmail/scan";

export interface RunReviewOpts {
  source: string;
  json?: boolean;
  _scanReportDir?: string;
  _input?: NodeJS.ReadableStream;
  _output?: NodeJS.WritableStream;
}

export async function runReviewFilters(opts: RunReviewOpts): Promise<void> {
  const dir = opts._scanReportDir ?? join(homedir(), ".engram", "scan-reports");
  const latest = findLatestReport(dir, opts.source);
  if (!latest) {
    process.stderr.write(`No scan report for ${opts.source}. Run: engram scan ${opts.source}\n`);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(latest, "utf8"));

  let rules: FilterRule[] = [];
  if (opts.source === "gmail") {
    rules = await reviewGmail(report, opts);
  } else {
    process.stderr.write(`unknown source: ${opts.source}\n`);
    process.exit(1);
  }

  if (rules.length > 0) {
    await addFilterRules(rules);
    process.stdout.write(`\nAdded ${rules.length} filter rule(s).\n`);
  } else {
    process.stdout.write(`\nNo rules added.\n`);
  }
}

function findLatestReport(dir: string, source: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith(`${source}-`) && f.endsWith(".json"))
      .sort()
      .reverse();
    return files[0] ? join(dir, files[0]) : null;
  } catch {
    return null;
  }
}

async function reviewGmail(report: ScanReport, opts: RunReviewOpts): Promise<FilterRule[]> {
  const candidates = report.senders.filter((s) => s.score >= 20);
  if (candidates.length === 0) return [];
  const now = Math.floor(Date.now() / 1000);

  if (opts.json) {
    return candidates.filter((s) => s.default_hide).map((s) => candidateToRule(s, now));
  }

  const rl = createInterface({ input: opts._input ?? stdin, output: opts._output ?? stdout });
  try {
    const out = opts._output ?? stdout;
    out.write(`\nGmail filter review — ${report.total_messages} msgs over ${report.window_days}d\n`);
    out.write(`${candidates.length} senders flagged. [Enter]=accept default, [n]=keep visible, [q]=stop.\n\n`);

    const rules: FilterRule[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const s = candidates[i]!;
      const line = formatGmailRow(s);
      const ans = (await rl.question(`${(i + 1).toString().padStart(3)}/${candidates.length}  ${line}  > `))
        .trim()
        .toLowerCase();
      if (ans === "q") break;
      if (ans === "n") continue;
      if (ans === "" && !s.default_hide) continue;
      rules.push(candidateToRule(s, now));
    }
    return rules;
  } finally {
    rl.close();
  }
}

function formatGmailRow(s: SenderRow): string {
  const flag = s.default_hide ? "[hide]" : "[show]";
  const sig = [
    s.has_list_unsubscribe >= 0.5 ? "unsub" : null,
    s.has_precedence_bulk >= 0.5 ? "bulk" : null,
    s.user_replied ? "replied" : null,
  ]
    .filter(Boolean)
    .join(",");
  const subj = s.sample_subjects[0]?.slice(0, 40) ?? "";
  return `${flag} ${s.sender.padEnd(36)} ${String(s.count).padStart(4)} msgs · ${sig.padEnd(20)} · "${subj}"`;
}

function candidateToRule(s: SenderRow, now: number): FilterRule {
  return {
    source: "gmail",
    match: { kind: "sender_email", value: s.sender },
    added_ts: now,
    reason: `score ${s.score}, ${s.count} msgs`,
  };
}
