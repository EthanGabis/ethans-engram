import { openDb, defaultDbPath } from "../../db";
import { getUserIdentity, userEmailSet } from "../../identity";

export async function runBackfillActive(opts?: { dbPath?: string }): Promise<{ tagged: number; skipped: number }> {
  const db = openDb(opts?.dbPath ?? defaultDbPath());
  const identity = getUserIdentity(db);
  const userEmails = identity ? userEmailSet(identity) : new Set<string>();

  const rows = db.query("SELECT id, source, type, payload, active FROM raw_events").all() as Array<{
    id: number;
    source: string;
    type: string;
    payload: string;
    active: number | null;
  }>;

  let tagged = 0;
  let skipped = 0;

  const tx = db.transaction(() => {
    for (const r of rows) {
      let payload: any;
      try { payload = JSON.parse(r.payload); } catch { skipped++; continue; }

      const computed = computeActive(r.source, payload, userEmails);
      if (computed === null) { skipped++; continue; }

      const desiredInt = computed ? 1 : 0;
      if (r.active === desiredInt) continue;

      db.query("UPDATE raw_events SET active = ? WHERE id = ?").run(desiredInt, r.id);
      tagged++;
    }

    // Mark dependent legos dirty so next narrate run propagates the change.
    // Done inside the transaction so backfill is atomic.
    if (tagged > 0) {
      db.query("UPDATE legos SET state = 'dirty' WHERE grain IN ('day','session','week') AND state IN ('done', 'empty')").run();
    }
  });
  tx();

  db.close();
  return { tagged, skipped };
}

function computeActive(source: string, payload: any, userEmails: Set<string>): boolean | null {
  if (source === "gmail") {
    if (userEmails.size === 0) return null;
    const sender = String(payload.sender ?? "").toLowerCase();
    const to = (Array.isArray(payload.to) ? payload.to : []).map((s: string) => String(s).toLowerCase());
    return userEmails.has(sender) || to.some((r: string) => userEmails.has(r));
  }
  if (source === "calendar") return false;
  // claude, git, openclaw, agent — always active
  return true;
}
