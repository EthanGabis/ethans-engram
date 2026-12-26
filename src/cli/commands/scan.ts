import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanGmail } from "../../connectors/gmail/scan";

export interface RunScanOpts {
  source: string;
  json?: boolean;
  days?: number;
  _scanReportDir?: string;
}

export async function runScan(opts: RunScanOpts): Promise<void> {
  const dir = opts._scanReportDir ?? join(homedir(), ".engram", "scan-reports");
  mkdirSync(dir, { recursive: true });

  if (opts.source === "gmail") {
    const report = await scanGmail({ days: opts.days ?? 14 });
    const path = join(dir, `gmail-${report.scanned_ts}.json`);
    writeFileSync(path, JSON.stringify(report, null, 2));
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, data: { path, report } }, null, 2) + "\n");
      return;
    }
    const hide = report.senders.filter((s) => s.default_hide);
    process.stdout.write(
      `\nGmail scan: ${report.total_messages} messages, ${report.senders.length} senders, ${hide.length} flagged.\nReport: ${path}\n\nNext: engram review-filters gmail\n`,
    );
    return;
  }

  process.stderr.write(`unknown scan source: ${opts.source}\n`);
  process.exit(1);
}
