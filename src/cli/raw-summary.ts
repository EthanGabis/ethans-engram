import type { RawEventRow } from "../db";

export function deriveRawSummary(row: RawEventRow): string {
  const p = (row.payload ?? {}) as Record<string, unknown>;
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = p[k];
      if (typeof v === "string" && v.trim()) return clean(v);
    }
    return "";
  };
  const squeeze = (s: string, max: number) =>
    s.length > max ? s.slice(0, max - 1) + "…" : s;

  if (row.source === "claude") {
    const text = squeeze(pick("text"), 220);
    if (!text) return "";
    if (row.type === "user_said") return `user: "${text}"`;
    if (row.type === "agent_said") return `agent: "${text}"`;
    return `${row.type.replace(/_/g, " ")}: "${text}"`;
  }
  if (row.source === "git") {
    const repo = String(p.repo ?? "");
    const msg = squeeze(pick("message"), 220);
    return msg ? `Pushed to ${repo}: "${msg}"` : (repo ? `Pushed a commit to ${repo}` : "");
  }
  if (row.source === "gmail") {
    const subject = squeeze(pick("subject"), 140);
    const snippet = squeeze(pick("snippet"), 140);
    if (!subject && !snippet) return "";
    return subject + (snippet ? ` — ${snippet}` : "");
  }
  const generic = squeeze(pick("text", "message", "subject", "snippet", "title", "content"), 220);
  return generic;
}
