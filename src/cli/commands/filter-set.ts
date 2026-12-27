// engram filter-set gmail <sender-email> <hide|show>
//
// Hides or shows one sender in the review of a `--full` catchup. It writes or removes an exact gmail
// sender_email rule. `filter-decide` instead resolves drift candidates, and its `no` writes a
// dismissal. No cascade here, because the catchup narrates the whole window under the final rules;
// outside a catchup, use filter-decide.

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
