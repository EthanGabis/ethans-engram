// engram filter-set gmail <sender-email> <hide|show>
//
// The per-sender apply primitive for the --full scan-checkpoint review. Unlike
// `filter-decide` (which only resolves drift candidates and whose `no` writes a
// DISMISSAL), this writes/removes an exact gmail sender_email filter rule. No
// cascade — the catchup --resume re-narrates the whole window under the final
// rules. (For an immediate single-sender re-narration outside catchup, use
// filter-decide.)

import { addFilterRules, removeFilterRule, ruleKey, type FilterRule } from "../../config";
import { invalidateFilterRuleCache } from "../../events/predicates";

export interface FilterSetOpts {
  source: "gmail";
  value: string;
  decision: "hide" | "show";
}

export interface FilterSetResult {
  action: "hidden" | "shown";
  name: string;
  ruleAdded: boolean;
  ruleRemoved: boolean;
}

export async function runFilterSet(opts: FilterSetOpts): Promise<FilterSetResult> {
  if (opts.source !== "gmail") {
    process.stderr.write(
      `engram filter-set: only gmail is supported (got "${opts.source}").\n`,
    );
    process.exit(1);
  }
  const email = opts.value.trim().toLowerCase();
  if (!email.includes("@")) {
    process.stderr.write(`engram filter-set: "${opts.value}" is not an email address.\n`);
    process.exit(1);
  }
  const rule: FilterRule = {
    source: "gmail",
    match: { kind: "sender_email", value: email },
    added_ts: Math.floor(Date.now() / 1000),
    reason: "filter-set",
  };

  if (opts.decision === "hide") {
    await addFilterRules([rule]);
    invalidateFilterRuleCache();
    process.stdout.write(`Hidden "${email}" — excluded when the timeline is (re-)narrated.\n`);
    return { action: "hidden", name: email, ruleAdded: true, ruleRemoved: false };
  }
  await removeFilterRule(ruleKey(rule));
  invalidateFilterRuleCache();
  process.stdout.write(`Showing "${email}" — included when the timeline is (re-)narrated.\n`);
  return { action: "shown", name: email, ruleAdded: false, ruleRemoved: true };
}
