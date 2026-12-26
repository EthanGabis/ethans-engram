// Drift adapter for Gmail: groups by sender email, surfaces senders the user
// has stopped replying to. Conversation key = lowered sender email (which is
// also the natural filter-rule value).

import type { DriftAdapter } from "../../events/drift";

export const gmailDriftAdapter: DriftAdapter = {
  source: "gmail",
  innerKeySql: `lower(json_extract(payload, '$.sender'))`,
  outerKeySql: `lower(json_extract(e.payload, '$.sender'))`,
  matchRuleSql: `json_object('kind', 'sender_email', 'value', lower(json_extract(payload, '$.sender')))`,
  receivedTypeSql: `type = 'email_received'`,
  sentTypeSql: `type = 'email_sent'`,
  sampleSubjectSql: `MAX(json_extract(payload, '$.subject'))`,
};
