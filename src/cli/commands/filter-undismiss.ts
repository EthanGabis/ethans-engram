// engram filter-undismiss <source> <conversation_key>
//
// Reverses a `filter-decide ... no`. Removes the (source, conversation_key)
// entry from `filter_dismissed`. The conversation may surface again in a
// future PENDING REVIEW block IF the drift gates still match.
//
// Exits 1 if no matching dismissal exists, with a stderr message.

import { removeFilterDismissed, loadConfig } from "../../config";

export interface FilterUndismissOpts {
  source: string;
  key: string;
}

export async function runFilterUndismiss({ source, key }: FilterUndismissOpts): Promise<void> {
  const cfg = loadConfig();
  const compositeKey = `${source}:${key.toLowerCase()}`;
  const exists = (cfg.filter_dismissed ?? []).some(
    (d) => `${d.source}:${d.conversation_key.toLowerCase()}` === compositeKey,
  );
  if (!exists) {
    process.stderr.write(`No dismissal found for ${source}/${key}\n`);
    process.exit(1);
  }
  await removeFilterDismissed(compositeKey);
  process.stdout.write(
    `Un-dismissed ${source}/${key}. May surface in future snapshots if rule conditions are met again.\n`,
  );
}
