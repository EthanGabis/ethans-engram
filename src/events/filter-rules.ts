import type { FilterRule, FilterRuleMatch } from "../config";

export interface FilterableEvent {
  source: string;
  payload: Record<string, unknown>;
}

export function eventMatchesRule(event: FilterableEvent, rule: FilterRule): boolean {
  if (event.source !== rule.source) return false;
  return matchesPayload(event.payload, rule.match);
}

export function eventIsHidden(event: FilterableEvent, rules: FilterRule[]): boolean {
  for (const r of rules) if (eventMatchesRule(event, r)) return true;
  return false;
}

function matchesPayload(payload: Record<string, unknown>, match: FilterRuleMatch): boolean {
  switch (match.kind) {
    case "sender_email": {
      const sender = (payload.sender as string | undefined)?.toLowerCase();
      return sender === match.value.toLowerCase();
    }
    case "sender_domain": {
      const sender = (payload.sender as string | undefined)?.toLowerCase();
      if (!sender) return false;
      const at = sender.lastIndexOf("@");
      if (at < 0) return false;
      return sender.slice(at + 1) === match.value.toLowerCase();
    }
    case "list_id": {
      const listId = (payload.list_id as string | undefined)?.toLowerCase();
      return listId === match.value.toLowerCase();
    }
  }
}

/**
 * Compile rules into a SQL WHERE fragment that excludes matching rows.
 * Returns a string usable as `AND (${returned})` against the `raw_events e` alias.
 * Returns "1=1" (no-op) when rules is empty.
 *
 * A missing field must read as '': a NULL makes the whole NOT(...) NULL and hides the row.
 *
 * For sender_domain, uses `lower(json_extract(...)) LIKE '%@domain.com'`. SQL LIKE
 * with no trailing '%' is anchored at the string end, so this is NOT vulnerable
 * to `attacker@github.com.evil.com`.
 */
export function compileRulesToSqlPredicate(rules: FilterRule[]): string {
  if (rules.length === 0) return "1=1";
  const clauses: string[] = [];
  for (const r of rules) {
    const src = sqlStr(r.source);
    switch (r.match.kind) {
      case "sender_email":
        clauses.push(
          `(e.source = ${src} AND lower(coalesce(json_extract(e.payload, '$.sender'), '')) = ${sqlStr(r.match.value.toLowerCase())})`,
        );
        break;
      case "sender_domain":
        clauses.push(
          `(e.source = ${src} AND lower(coalesce(json_extract(e.payload, '$.sender'), '')) LIKE ${sqlStr("%@" + r.match.value.toLowerCase())})`,
        );
        break;
      case "list_id":
        clauses.push(
          `(e.source = ${src} AND lower(coalesce(json_extract(e.payload, '$.list_id'), '')) = ${sqlStr(r.match.value.toLowerCase())})`,
        );
        break;
    }
  }
  // A config can hold rule kinds that this version does not know.
  if (clauses.length === 0) return "1=1";
  return `NOT (${clauses.join(" OR ")})`;
}

function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}
