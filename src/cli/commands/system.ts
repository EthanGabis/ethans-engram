// Secret-safe system control panel for `engram system`.
//
// Composes three data sources into a single human-readable text panel:
//   1. Daemon liveness + watermarks + dirty count — from handleStatus()
//   2. Per-connector state + event counts — from getDoctorData()
//   3. User-visible config fields — from loadConfig(), with secrets masked
//
// Masking rules (enforced inline — no external helper required):
//   - sources.calendar.ical_url  → "set ✓" / "not set"
//   - user.primary.phone         → "set ✓"         (NEVER the number)
//   - filter_rules, filter_dismissed, meta  → OMITTED entirely
//
// Backward-compat: this file is new (additive), no signature changes elsewhere.

import type { Database } from "bun:sqlite";
import { handleStatus } from "../../verbs/handlers";
import { getDoctorData, type DoctorData } from "./doctor";
import { loadConfig } from "../../config";

export function renderSystem(db: Database): string {
  const lines: string[] = [];

  // ── Section 1: Daemon + watermarks + dirty count ────────────────────────────
  const statusResult = handleStatus(db);
  lines.push("── daemon ──────────────────────────────────────────────────────");
  for (const l of statusResult._lines) {
    lines.push(l);
  }

  // ── Section 2: Per-connector state ──────────────────────────────────────────
  lines.push("");
  lines.push("── connectors ──────────────────────────────────────────────────");

  let doctorData: DoctorData;
  try {
    doctorData = getDoctorData();
  } catch (err) {
    lines.push(`(connector probe failed: ${err instanceof Error ? err.message : String(err)})`);
    doctorData = {
      daemon: { running: false },
      sources: {} as DoctorData["sources"],
    };
  }

  const ORDER = ["claude", "codex", "openclaw", "git", "gmail", "calendar"] as const;
  const maxLen = Math.max(...ORDER.map((n) => n.length));

  for (const name of ORDER) {
    const s = doctorData.sources[name];
    if (!s) continue;

    let status: string;
    if (!s.installed) {
      status = "✗ not installed";
    } else if (!s.configured) {
      status = "⏳ not configured";
    } else if (s.auth === false) {
      status = "✗ auth missing";
    } else {
      const parts = ["✓ ok"];
      if (s.last_poll_ts !== null && s.last_poll_ts !== undefined) {
        const ageSec = Math.floor(Date.now() / 1000) - s.last_poll_ts;
        const ageMin = Math.floor(ageSec / 60);
        const pollStr = ageMin < 1 ? `${ageSec}s ago` : ageMin < 60 ? `${ageMin}m ago` : `${Math.floor(ageMin / 60)}h ago`;
        parts.push(`last poll ${pollStr}`);
      }
      status = parts.join(" · ");
    }

    lines.push(`${name.padEnd(maxLen)}   ${status}`);
  }

  // ── Section 3: Config (secret-masked) ───────────────────────────────────────
  lines.push("");
  lines.push("── config ──────────────────────────────────────────────────────");

  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch {
    lines.push("(config load failed)");
    return lines.join("\n");
  }

  // User identity fields
  const name = cfg.user?.primary?.name ?? "(not set)";
  const email = cfg.user?.primary?.email ?? "(not set)";
  // Phone: mask to "set ✓" if present — never show the number
  const phoneDisplay = cfg.user?.primary?.phone ? "set ✓" : "(not set)";
  const tz = cfg.user?.timezone ?? "(not set)";

  lines.push(`user.name       ${name}`);
  lines.push(`user.email      ${email}`);
  lines.push(`user.phone      ${phoneDisplay}`);
  lines.push(`user.timezone   ${tz}`);
  lines.push("");

  // Model + daemon params
  lines.push(`model           ${cfg.model ?? "(not set)"}`);
  lines.push(`daemon.catchup  ${cfg.daemon?.catchup_days ?? 30} days`);

  // Budgets (from config if present, else standard defaults)
  const readBudget = (cfg as any).read_budget;
  const injBudget = (cfg as any).injection_budget;
  if (readBudget !== undefined) lines.push(`read_budget     ${readBudget}`);
  if (injBudget !== undefined) lines.push(`injection_budget ${injBudget}`);

  // Calendar iCal URL: mask to "set ✓" / "not set"
  const icalSet = !!cfg.sources?.calendar?.ical_url;
  lines.push("");
  lines.push(`calendar.ical_url  ${icalSet ? "set ✓" : "not set"}`);

  // filter_rules / filter_dismissed / meta: intentionally OMITTED
  lines.push("");

  return lines.join("\n");
}
